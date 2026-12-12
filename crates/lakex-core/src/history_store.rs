//! 桌面历史快照只读查询（Tauri/Rust 迁移，先只读切片）。
//!
//! # 职责（对应 electron/historyRepository.ts）
//!
//! - list_note_history(note_id)：note_history h LEFT JOIN notes n，按 created_at DESC
//!   返回前端 NoteHistoryEntry（camelCase；kind 来自 notes.kind）。
//! - read_history_snapshot(history_id)：按 note_history.file_path 读
//!   history/{noteId}/...body.gz，解压成正文（doc = Lake HTML，usheet/bitable/board/ink =
//!   各自内部 JSON），并回传 kind/createdAt/contentHash。
//! - history_stats()：快照条数与总字节数。
//!
//! **只读**：本文件不创建/恢复/删除快照，不写任何表、不写盘。创建/恢复/清理属于后续写平面切片
//! （electron/historyLifecycle.ts 的 createHistorySnapshot / restoreHistory / deleteHistory /
//! cleanupHistory），不要在这里偷偷补实现。
//!
//! # 语义来源
//!
//! - electron/historyRepository.ts：list/preview 的 SQL、字段映射、kind 归一化；
//! - electron/historyLifecycle.ts：快照文件是「正文原文 gzip」，相对路径以 workspace root 为基准；
//! - electron/schemaInit.ts：note_history 现实列（不新增列）；
//! - src/lib/native.ts 的 NoteHistoryEntry：跨语言字段名与可空性；
//! - src/core/noteKind.ts：非法/缺失 kind 一律降级 "doc"（AGENTS §3#7 不做旧数据兼容）。
//!
//! # 为什么自带 gzip 解码（而不是 flate2）
//!
//! 本切片的所有权约定是「只新增本文件、不改 Cargo.toml」，而 lakex-core 当前没有
//! flate2/miniz_oxide 依赖。这里内置最小 RFC 1952（gzip 包装）+ RFC 1951（DEFLATE）
//! 解码器，覆盖 stored / fixed Huffman / dynamic Huffman 三种块，并校验 CRC32 与 ISIZE。
//! 后续若要换 flate2，只需替换 gunzip 的实现，公共 API/测试不用改。同步路径（写快照）
//! 不在本切片，不要在这里加压缩器。
//!
//! # 集成（需要 lead 做的一次性动作）
//!
//! 1. crates/lakex-core/src/lib.rs：加 mod history_store; 与 pub use history_store::*;
//!    （未加声明前本文件不参与构建）。
//! 2. src-tauri/src/lib.rs 的 q_history 命令：
//!    use lakex_core::StoreHistoryRead;
//!    let history = state.store.history_store()?;
//!    let entries = history.list_note_history(&note_id)?;        // IPC list_note_history
//!    let snapshot = history.read_history_snapshot(history_id)?;  // IPC previewHistorySnapshot
//!    let stats = history.stats()?;                               // IPC getHistoryStats
//! 3. 前端 previewHistorySnapshot 的 plain 字段仍由 TS 派生
//!    （doc 用 lakeHtmlToPlain、非 doc 用 searchTextForKind）；Rust 只回原文 content。
//!    getLastHistoryCleanup 等设备状态键不在本切片。
//! 4. 错误：HistoryError 已细分「行不存在 / 文件缺失 / 路径非法 / 快照损坏」，命令层直接
//!    转成 Tauri 错误串即可；**文件缺失不能让整个列表/历史面板崩**（UI 侧按缺失展示）。
//!
//! # 调用方分类（AGENTS §3#23）
//!
//! 本文件全部是 R（读）：不参与同步镜像写，也不含用户写守卫。
//!
//! # 安全边界
//!
//! file_path 是数据库里的相对路径。读取前按组件校验并拒绝绝对路径 / .. / 前缀，
//! 防止坏库或篡改行把读取带出 workspace root。

use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::MutexGuard,
};

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::store::{Store, StoreError};

/// 单条历史快照解压后的内存上限（防解压炸弹；正常笔记正文远小于此值）。
const MAX_SNAPSHOT_BYTES: usize = 256 * 1024 * 1024;

/// 历史快照条目（与 src/lib/native.ts 的 NoteHistoryEntry 同形）。
///
/// protectedUntil 必须序列化成 null（前端类型是 string | null），不能省略字段。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteHistoryEntry {
    /// note_history.id（前端 number；Rust 用 i64 保真 SQLite INTEGER）。
    pub id: i64,
    /// note_history.created_at（ISO 字符串，应用侧单调 +1ms 保证排序稳定）。
    pub created_at: String,
    /// gzip 文件字节数（note_history.size），不是解压后大小。
    pub size: i64,
    /// 正文 sha256（note_history.content_hash）。
    pub content_hash: String,
    /// 快照引用的资产数（note_history.ref_count）。
    pub ref_count: i64,
    /// 相对 workspace root 的快照路径（如 history/{noteId}/xxx.body.gz）。
    pub file_path: String,
    /// 冲突归档保护截止时间（ISO）；None = 普通快照。
    pub protected_until: Option<String>,
    /// 文档类型（notes.kind，经 normalize_note_kind 归一）。
    pub kind: String,
}

/// 一条快照解压后的正文与元数据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySnapshot {
    /// 文档类型（同篇文档的所有快照同类型）。
    pub kind: String,
    /// 正文原文：doc = Lake HTML；usheet/bitable/board/ink = 各自内部 JSON。
    pub content: String,
    pub created_at: String,
    pub content_hash: String,
}

/// 历史快照汇总（与 HistoryRepository.stats() 同形）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryStats {
    pub snapshot_count: i64,
    pub total_bytes: i64,
}

pub type HistoryResult<T> = std::result::Result<T, HistoryError>;

/// 只读历史查询错误。比 StoreError 多三种快照文件语义，便于命令层/UI 区分展示。
#[derive(Debug, thiserror::Error)]
pub enum HistoryError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("history snapshot not found: {0}")]
    NotFound(String),
    #[error("invalid note id: {0}")]
    InvalidId(String),
    /// 行还在，但对应的 gzip 文件已不在磁盘上（手动删数据 / 清理竞态）。
    #[error("history snapshot file missing: {0}")]
    SnapshotFileMissing(String),
    /// 数据库里的 file_path 试图逃出 workspace root（绝对路径 / .. / 盘符前缀）。
    #[error("invalid history file path: {0}")]
    InvalidFilePath(String),
    /// gzip 头、DEFLATE 流、CRC32 或 ISIZE 校验失败。
    #[error("corrupt history snapshot: {0}")]
    CorruptSnapshot(String),
    #[error("transaction: {0}")]
    Transaction(String),
}

impl From<StoreError> for HistoryError {
    fn from(value: StoreError) -> Self {
        match value {
            StoreError::Sqlite(error) => HistoryError::Sqlite(error),
            StoreError::Io(error) => HistoryError::Io(error),
            StoreError::NotFound(message) => HistoryError::NotFound(message),
            StoreError::InvalidId(id) => HistoryError::InvalidId(id),
            StoreError::Transaction(message) => HistoryError::Transaction(message),
        }
    }
}

// ---------------------------------------------------------------------------
// 公共只读 API（自由函数：可直接用 &Connection，便于单测与命令层复用）
// ---------------------------------------------------------------------------

/// 任意输入 → 合法 kind（与 src/core/noteKind.ts 的 normalizeNoteKind 同口径）。
pub fn normalize_note_kind(value: Option<&str>) -> &'static str {
    match value {
        Some("usheet") => "usheet",
        Some("bitable") => "bitable",
        Some("board") => "board",
        Some("ink") => "ink",
        _ => "doc",
    }
}

/// 列出某篇文档的全部历史快照（新的在前）。
pub fn list_note_history(conn: &Connection, note_id: &str) -> HistoryResult<Vec<NoteHistoryEntry>> {
    // 与 electron/historyRepository.ts listForNote 同一条 SQL；额外用 id DESC 让同毫秒
    // 的极端情况也有稳定顺序（应用侧 created_at 已单调 +1ms，正常不会命中）。
    let mut stmt = conn.prepare(
        "SELECT h.id,h.created_at,h.size,h.content_hash,h.ref_count,h.file_path,h.protected_until,n.kind \
         FROM note_history h LEFT JOIN notes n ON n.id = h.note_id \
         WHERE h.note_id = ?1 ORDER BY h.created_at DESC, h.id DESC",
    )?;
    let rows = stmt.query_map([note_id], |row| {
        let kind: Option<String> = row.get(7)?;
        Ok(NoteHistoryEntry {
            id: row.get(0)?,
            created_at: row.get(1)?,
            size: row.get(2)?,
            content_hash: row.get(3)?,
            ref_count: row.get(4)?,
            file_path: row.get(5)?,
            protected_until: row.get(6)?,
            kind: normalize_note_kind(kind.as_deref()).to_string(),
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(HistoryError::from)
}

/// 读取并解压一条历史快照。
///
/// 行不存在 → NotFound；文件不存在 → SnapshotFileMissing；gzip 损坏 → CorruptSnapshot。
pub fn read_history_snapshot(
    conn: &Connection,
    root: &Path,
    history_id: i64,
) -> HistoryResult<HistorySnapshot> {
    let row = conn
        .query_row(
            "SELECT h.file_path,h.created_at,h.content_hash,n.kind \
             FROM note_history h LEFT JOIN notes n ON n.id = h.note_id WHERE h.id = ?1",
            [history_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| HistoryError::NotFound(history_id.to_string()))?;
    let (file_path, created_at, content_hash, kind) = row;
    let absolute = resolve_snapshot_path(root, &file_path)?;
    let compressed = match fs::read(&absolute) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(HistoryError::SnapshotFileMissing(
                absolute.to_string_lossy().to_string(),
            ));
        }
        Err(error) => return Err(HistoryError::Io(error)),
    };
    let bytes = gunzip(&compressed).map_err(|message| {
        HistoryError::CorruptSnapshot(format!("{}: {message}", absolute.display()))
    })?;
    Ok(HistorySnapshot {
        kind: normalize_note_kind(kind.as_deref()).to_string(),
        // 与 TS zlib.gunzipSync(...).toString("utf8") 同口径：非法 UTF-8 用替换字符，
        // 不把单条坏正文升级成整个历史面板不可用。
        content: String::from_utf8_lossy(&bytes).to_string(),
        created_at,
        content_hash,
    })
}

/// 全库历史快照汇总（条数 + gzip 字节数）。
pub fn history_stats(conn: &Connection) -> HistoryResult<HistoryStats> {
    let (snapshot_count, total_bytes) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(size),0) FROM note_history",
        [],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
    )?;
    Ok(HistoryStats { snapshot_count, total_bytes })
}

// ---------------------------------------------------------------------------
// Store 集成（不碰私有字段：只用 pub lock() / workspace_root()）
// ---------------------------------------------------------------------------

/// 用 Store 的公开方法拿到一次历史只读句柄（持 MutexGuard，一次调用只锁一次库）。
///
/// 用法：
///   use lakex_core::StoreHistoryRead;
///   let history = store.history_store()?;
///   let entries = history.list_note_history(&note_id)?;
pub trait StoreHistoryRead {
    fn history_store(&self) -> HistoryResult<HistoryStore<'_>>;
}

impl StoreHistoryRead for Store {
    fn history_store(&self) -> HistoryResult<HistoryStore<'_>> {
        Ok(HistoryStore { conn: self.lock()?, root: self.workspace_root() })
    }
}

/// 持有工作区连接锁的历史只读句柄；生命周期内串行执行读命令。
///
/// 只读：方法全部走 &self，不暴露 Connection 可变访问，也不落任何写。
pub struct HistoryStore<'a> {
    conn: MutexGuard<'a, Connection>,
    root: &'a Path,
}

impl HistoryStore<'_> {
    /// 列出某篇文档的全部历史快照（新的在前）。
    pub fn list_note_history(&self, note_id: &str) -> HistoryResult<Vec<NoteHistoryEntry>> {
        list_note_history(&self.conn, note_id)
    }

    /// 读取并解压一条历史快照。
    pub fn read_history_snapshot(&self, history_id: i64) -> HistoryResult<HistorySnapshot> {
        read_history_snapshot(&self.conn, self.root, history_id)
    }

    /// 全库历史快照汇总。
    pub fn stats(&self) -> HistoryResult<HistoryStats> {
        history_stats(&self.conn)
    }
}

// ---------------------------------------------------------------------------
// 内部：路径安全
// ---------------------------------------------------------------------------

/// 把数据库里的相对路径解析到 workspace root 下；拒绝逃逸路径。
fn resolve_snapshot_path(root: &Path, relative: &str) -> HistoryResult<PathBuf> {
    if relative.trim().is_empty() {
        return Err(HistoryError::InvalidFilePath(relative.to_string()));
    }
    let candidate = Path::new(relative);
    if candidate.is_absolute() {
        return Err(HistoryError::InvalidFilePath(relative.to_string()));
    }
    let mut resolved = root.to_path_buf();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => resolved.push(part),
            // 允许 "./history/..." 这类历史写法；真正危险的是 .. 与根/前缀。
            Component::CurDir => {}
            _ => return Err(HistoryError::InvalidFilePath(relative.to_string())),
        }
    }
    Ok(resolved)
}

// ---------------------------------------------------------------------------
// 内部：gzip (RFC 1952) + DEFLATE (RFC 1951) 解码
// ---------------------------------------------------------------------------

const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];
const GZIP_COMPRESSION_METHOD_DEFLATE: u8 = 8;
const DEFLATE_MAX_BITS: usize = 15;

/// dynamic block 里 code length 码表的传输顺序（RFC 1951 §3.2.7）。
const CODE_LENGTH_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

/// 长度码 257..=285 的基数与额外位数。
const LENGTH_BASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
    131, 163, 195, 227, 258,
];
const LENGTH_EXTRA: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];

/// 距离码 0..=29 的基数与额外位数。
const DIST_BASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12,
    13, 13,
];

/// LSB-first 位读取器（DEFLATE 的比特序）。
struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
    buf: u64,
    bits: u32,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0, buf: 0, bits: 0 }
    }

    fn bit(&mut self) -> Result<u32, String> {
        if self.bits == 0 {
            let byte = *self
                .data
                .get(self.pos)
                .ok_or_else(|| "deflate stream truncated".to_string())?;
            self.pos += 1;
            self.buf = byte as u64;
            self.bits = 8;
        }
        let value = (self.buf & 1) as u32;
        self.buf >>= 1;
        self.bits -= 1;
        Ok(value)
    }

    /// 读 count 个比特，第一个比特落在最低位（与 DEFLATE 的 LSB-first 一致）。
    fn bits(&mut self, count: u32) -> Result<u32, String> {
        let mut value = 0u32;
        for index in 0..count {
            value |= self.bit()? << index;
        }
        Ok(value)
    }

    /// 跳过当前字节剩余的填充位（stored block 与 gzip trailer 前必须对齐）。
    fn align_to_byte(&mut self) {
        self.bits -= self.bits % 8;
    }

    /// 已消费的完整字节数（含当前已被部分消费的那个字节）。
    fn consumed_bytes(&self) -> usize {
        self.pos - (self.bits as usize / 8)
    }
}

/// 规范 Huffman 树（计数 + 按长度排序的符号表），解码算法与 zlib puff 一致。
struct Huffman {
    count: [u16; DEFLATE_MAX_BITS + 1],
    symbol: Vec<u16>,
}

impl Huffman {
    fn new(lengths: &[u8]) -> Result<Self, String> {
        let mut count = [0u16; DEFLATE_MAX_BITS + 1];
        for &length in lengths {
            if length as usize > DEFLATE_MAX_BITS {
                return Err(format!("Huffman code length out of range: {length}"));
            }
            count[length as usize] += 1;
        }
        count[0] = 0;
        let mut left = 1i32;
        for length in 1..=DEFLATE_MAX_BITS {
            left <<= 1;
            left -= count[length] as i32;
            if left < 0 {
                return Err("over-subscribed Huffman tree".to_string());
            }
        }
        let mut offsets = [0u16; DEFLATE_MAX_BITS + 1];
        for length in 1..DEFLATE_MAX_BITS {
            offsets[length + 1] = offsets[length] + count[length];
        }
        let mut symbol = vec![0u16; lengths.len()];
        for (index, &length) in lengths.iter().enumerate() {
            if length != 0 {
                symbol[offsets[length as usize] as usize] = index as u16;
                offsets[length as usize] += 1;
            }
        }
        Ok(Self { count, symbol })
    }

    fn decode(&self, reader: &mut BitReader<'_>) -> Result<u16, String> {
        let mut code = 0i32;
        let mut first = 0i32;
        let mut index = 0i32;
        for length in 1..=DEFLATE_MAX_BITS {
            code |= reader.bit()? as i32;
            let count = self.count[length] as i32;
            if code - first < count {
                return Ok(self.symbol[(index + (code - first)) as usize]);
            }
            index += count;
            first = (first + count) << 1;
            code <<= 1;
        }
        Err("invalid Huffman code".to_string())
    }
}

/// 解压一个完整 gzip 成员（单成员；快照由 Node zlib.gzipSync 生成，不会多成员）。
fn gunzip(data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 18 {
        return Err("gzip stream truncated".to_string());
    }
    if data[0..2] != GZIP_MAGIC {
        return Err("not a gzip stream".to_string());
    }
    if data[2] != GZIP_COMPRESSION_METHOD_DEFLATE {
        return Err(format!("unsupported gzip compression method: {}", data[2]));
    }
    let flags = data[3];
    if flags & 0xe0 != 0 {
        return Err("gzip reserved flags are set".to_string());
    }
    let mut pos = 10usize;
    if flags & 0x04 != 0 {
        // FEXTRA
        if pos + 2 > data.len() {
            return Err("gzip extra field truncated".to_string());
        }
        let extra_len = u16::from_le_bytes([data[pos], data[pos + 1]]) as usize;
        pos += 2;
        if pos + extra_len > data.len() {
            return Err("gzip extra field truncated".to_string());
        }
        pos += extra_len;
    }
    if flags & 0x08 != 0 {
        // FNAME
        skip_nul_terminated(data, &mut pos, "gzip file name")?;
    }
    if flags & 0x10 != 0 {
        // FCOMMENT
        skip_nul_terminated(data, &mut pos, "gzip comment")?;
    }
    if flags & 0x02 != 0 {
        // FHCRC：头部 CRC 不参与正文完整性（正文由 trailer 的 CRC32/ISIZE 兜底），只跳过。
        if pos + 2 > data.len() {
            return Err("gzip header CRC truncated".to_string());
        }
        pos += 2;
    }

    let mut reader = BitReader::new(&data[pos..]);
    let mut output: Vec<u8> = Vec::new();
    loop {
        let final_block = reader.bits(1)? == 1;
        let block_type = reader.bits(2)?;
        match block_type {
            0 => inflate_stored_block(&mut reader, &mut output)?,
            1 => {
                let (literals, distances) = fixed_trees()?;
                inflate_huffman_block(&mut reader, &mut output, &literals, &distances)?;
            }
            2 => {
                let (literals, distances) = dynamic_trees(&mut reader)?;
                inflate_huffman_block(&mut reader, &mut output, &literals, &distances)?;
            }
            _ => return Err(format!("invalid deflate block type: {block_type}")),
        }
        if final_block {
            break;
        }
    }
    reader.align_to_byte();
    let trailer_start = pos + reader.consumed_bytes();
    if trailer_start + 8 > data.len() {
        return Err("gzip trailer truncated".to_string());
    }
    let expected_crc = u32::from_le_bytes([
        data[trailer_start],
        data[trailer_start + 1],
        data[trailer_start + 2],
        data[trailer_start + 3],
    ]);
    let expected_size = u32::from_le_bytes([
        data[trailer_start + 4],
        data[trailer_start + 5],
        data[trailer_start + 6],
        data[trailer_start + 7],
    ]);
    if crc32(&output) != expected_crc {
        return Err("gzip CRC32 mismatch".to_string());
    }
    if output.len() as u32 != expected_size {
        return Err("gzip ISIZE mismatch".to_string());
    }
    Ok(output)
}

fn skip_nul_terminated(data: &[u8], pos: &mut usize, label: &str) -> Result<(), String> {
    while *pos < data.len() {
        let byte = data[*pos];
        *pos += 1;
        if byte == 0 {
            return Ok(());
        }
    }
    Err(format!("{label} is not NUL terminated"))
}

fn fixed_trees() -> Result<(Huffman, Huffman), String> {
    let mut literal_lengths = [0u8; 288];
    literal_lengths[0..=143].fill(8);
    literal_lengths[144..=255].fill(9);
    literal_lengths[256..=279].fill(7);
    literal_lengths[280..=287].fill(8);
    let literals = Huffman::new(&literal_lengths)?;
    // 固定距离码是 5 位；30/31 不合法，保留在树里但解码后拒绝。
    let distances = Huffman::new(&[5u8; 32])?;
    Ok((literals, distances))
}

fn dynamic_trees(reader: &mut BitReader<'_>) -> Result<(Huffman, Huffman), String> {
    let literal_count = reader.bits(5)? as usize + 257;
    let distance_count = reader.bits(5)? as usize + 1;
    let code_length_count = reader.bits(4)? as usize + 4;
    if literal_count > 286 || distance_count > 30 {
        return Err("dynamic Huffman counts out of range".to_string());
    }

    let mut code_length_lengths = [0u8; 19];
    for &position in CODE_LENGTH_ORDER.iter().take(code_length_count) {
        code_length_lengths[position] = reader.bits(3)? as u8;
    }
    let code_length_tree = Huffman::new(&code_length_lengths)?;

    let total = literal_count + distance_count;
    let mut lengths = vec![0u8; total];
    let mut index = 0usize;
    while index < total {
        let symbol = code_length_tree.decode(reader)?;
        match symbol {
            0..=15 => {
                lengths[index] = symbol as u8;
                index += 1;
            }
            16 => {
                let previous = *lengths
                    .get(index.wrapping_sub(1))
                    .ok_or_else(|| "repeat code 16 without previous length".to_string())?;
                let repeat = 3 + reader.bits(2)? as usize;
                fill_repeated(&mut lengths, &mut index, previous, repeat)?;
            }
            17 => {
                let repeat = 3 + reader.bits(3)? as usize;
                fill_repeated(&mut lengths, &mut index, 0, repeat)?;
            }
            18 => {
                let repeat = 11 + reader.bits(7)? as usize;
                fill_repeated(&mut lengths, &mut index, 0, repeat)?;
            }
            _ => return Err(format!("invalid code length symbol: {symbol}")),
        }
    }
    if lengths[256] == 0 {
        return Err("dynamic Huffman tree has no end-of-block code".to_string());
    }
    let literals = Huffman::new(&lengths[..literal_count])?;
    // 距离树可能全 0（块里没有匹配）；此时允许建树，但一旦真的解码距离就会报错。
    let distances = Huffman::new(&lengths[literal_count..])?;
    Ok((literals, distances))
}

fn fill_repeated(
    lengths: &mut [u8],
    index: &mut usize,
    value: u8,
    repeat: usize,
) -> Result<(), String> {
    if *index + repeat > lengths.len() {
        return Err("Huffman repeat overruns code length table".to_string());
    }
    lengths[*index..*index + repeat].fill(value);
    *index += repeat;
    Ok(())
}

fn inflate_stored_block(reader: &mut BitReader<'_>, output: &mut Vec<u8>) -> Result<(), String> {
    reader.align_to_byte();
    let length = reader.bits(16)? as usize;
    let inverse = reader.bits(16)? as usize;
    if length != (!inverse & 0xffff) {
        return Err("stored block length check failed".to_string());
    }
    if output.len() + length > MAX_SNAPSHOT_BYTES {
        return Err("history snapshot exceeds the size limit".to_string());
    }
    for _ in 0..length {
        output.push(reader.bits(8)? as u8);
    }
    Ok(())
}

fn inflate_huffman_block(
    reader: &mut BitReader<'_>,
    output: &mut Vec<u8>,
    literals: &Huffman,
    distances: &Huffman,
) -> Result<(), String> {
    loop {
        let symbol = literals.decode(reader)?;
        if symbol < 256 {
            if output.len() + 1 > MAX_SNAPSHOT_BYTES {
                return Err("history snapshot exceeds the size limit".to_string());
            }
            output.push(symbol as u8);
            continue;
        }
        if symbol == 256 {
            return Ok(());
        }
        let length_index = symbol as usize - 257;
        if length_index >= LENGTH_BASE.len() {
            return Err(format!("invalid length symbol: {symbol}"));
        }
        let length = LENGTH_BASE[length_index] as usize
            + reader.bits(LENGTH_EXTRA[length_index] as u32)? as usize;
        let distance_symbol = distances.decode(reader)? as usize;
        if distance_symbol >= DIST_BASE.len() {
            return Err(format!("invalid distance symbol: {distance_symbol}"));
        }
        let distance = DIST_BASE[distance_symbol] as usize
            + reader.bits(DIST_EXTRA[distance_symbol] as u32)? as usize;
        if distance == 0 || distance > output.len() {
            return Err("deflate distance out of range".to_string());
        }
        if output.len() + length > MAX_SNAPSHOT_BYTES {
            return Err("history snapshot exceeds the size limit".to_string());
        }
        // 允许重叠复制（distance < length 时逐字节复制，符合 DEFLATE 语义）。
        for _ in 0..length {
            let byte = output[output.len() - distance];
            output.push(byte);
        }
    }
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use rusqlite::params;

    /// Node zlib.gzipSync("<p>history v1</p>", { level: 6 })（fixed Huffman 块）。
    const GZIP_FIXED_TINY: &[u8] = &[0x1f,0x8b,0x08,0x00,0x00,0x00,0x00,0x00,0x00,0x13,0xb3,0x29,0xb0,0xcb,0xc8,0x2c,0x2e,0xc9,0x2f,0xaa,0x54,0x28,0x33,0xb4,0xd1,0x2f,0xb0,0x03,0x00,0xf0,0x51,0xe9,0x14,0x11,0x00,0x00,0x00];
    /// Node gzip 的中文样本（fixed Huffman + UTF-8 多字节）。
    const GZIP_FIXED_CJK: &[u8] = &[0x1f,0x8b,0x08,0x00,0x00,0x00,0x00,0x00,0x00,0x13,0xb3,0x29,0xb0,0x7b,0xda,0xd7,0xf6,0xb4,0x7f,0xd3,0xd3,0xfd,0xab,0x9f,0xb7,0x2e,0x57,0x78,0xb2,0x77,0xc1,0xd3,0xa5,0x7b,0x6d,0xf4,0x0b,0xec,0x00,0x0b,0xae,0xc8,0x1d,0x1a,0x00,0x00,0x00];
    /// Node gzip 的长正文（19689B → dynamic Huffman 块）。
    const GZIP_DYNAMIC_LONG: &[u8] = &[0x1f,0x8b,0x08,0x00,0x00,0x00,0x00,0x00,0x00,0x13,0xbd,0xda,0x3b,0x6e,0xd4,0x50,0x00,0x85,0xe1,0x9e,0x55,0xdc,0x1d,0xe0,0xe3,0xb7,0xa5,0x51,0xf6,0x72,0xa3,0x8c,0xc8,0x08,0x4f,0x62,0x89,0xa1,0x49,0x85,0x90,0xa0,0x4c,0x96,0x41,0x41,0xc7,0x06,0x58,0x0c,0x1a,0xb1,0x0d,0x34,0x12,0x5b,0xf8,0x5c,0xd8,0x8d,0x8b,0x53,0xfd,0xf2,0xeb,0x3b,0x6c,0x77,0xeb,0xe9,0xe9,0x58,0x9a,0x52,0xd7,0xed,0xb1,0x96,0xfb,0xe3,0xa5,0x96,0x0f,0xf5,0x7c,0xae,0xe5,0xe1,0xb8,0x5e,0x6a,0x39,0x6e,0x9f,0x4e,0xeb,0xf3,0x53,0x79,0xb9,0x5d,0xb8,0x1d,0x97,0xc7,0xdb,0xf9,0xf4,0x7c,0xa9,0xe5,0x63,0xdd,0xb6,0x5a,0xd6,0x7a,0xbe,0x7f,0xa8,0xe5,0xfc,0xb9,0x5c,0x5f,0xbf,0x5f,0xdf,0x7e,0x5d,0x7f,0xff,0xfc,0xfb,0xed,0xc7,0x9f,0x2f,0x5f,0x0f,0xef,0xb7,0xbb,0x77,0x87,0xff,0x03,0xd1,0x03,0xad,0x1e,0xe8,0xf4,0x40,0xaf,0x07,0x06,0x3d,0x30,0xea,0x81,0x49,0x0f,0xcc,0x7a,0x60,0xe1,0xa1,0xf9,0x94,0x79,0xcb,0xe1,0x31,0x87,0xd7,0x1c,0x9e,0x73,0x78,0xcf,0xe1,0x41,0x87,0x17,0x1d,0x9e,0x74,0x78,0xd3,0x2d,0x6f,0xba,0xf5,0xf7,0x67,0xde,0x74,0xcb,0x9b,0x6e,0x79,0xd3,0x2d,0x6f,0xba,0xe5,0x4d,0xb7,0xbc,0xe9,0x96,0x37,0xdd,0xf2,0xa6,0x3b,0xde,0x74,0xc7,0x9b,0xee,0xfc,0x43,0x37,0x6f,0xba,0xe3,0x4d,0x77,0xbc,0xe9,0x8e,0x37,0xdd,0xf1,0xa6,0x3b,0xde,0x74,0xc7,0x9b,0xee,0x79,0xd3,0x3d,0x6f,0xba,0xe7,0x4d,0xf7,0xfe,0x4d,0x9a,0x37,0xdd,0xf3,0xa6,0x7b,0xde,0x74,0xcf,0x9b,0xee,0x79,0xd3,0x3d,0x6f,0x7a,0xe0,0x4d,0x0f,0xbc,0xe9,0x81,0x37,0x3d,0xf0,0xa6,0x07,0xff,0x79,0x8c,0x37,0x3d,0xf0,0xa6,0x07,0xde,0xf4,0xc0,0x9b,0x1e,0x78,0xd3,0x23,0x6f,0x7a,0xe4,0x4d,0x8f,0xbc,0xe9,0x91,0x37,0x3d,0xf2,0xa6,0x47,0xff,0xcd,0x9b,0x37,0x3d,0xf2,0xa6,0x47,0xde,0xf4,0xc8,0x9b,0x9e,0x78,0xd3,0x13,0x6f,0x7a,0xe2,0x4d,0x4f,0xbc,0xe9,0x89,0x37,0x3d,0xf1,0xa6,0x27,0xff,0x23,0x8b,0x37,0x3d,0xf1,0xa6,0x27,0xde,0xf4,0xcc,0x9b,0x9e,0x79,0xd3,0x33,0x6f,0x7a,0xe6,0x4d,0xcf,0xbc,0xe9,0x99,0x37,0x3d,0xf3,0xa6,0x67,0xff,0x77,0x9a,0x37,0x3d,0xf3,0xa6,0x17,0xde,0xf4,0xc2,0x9b,0x5e,0x78,0xd3,0x0b,0x6f,0x7a,0xe1,0x4d,0x2f,0xbc,0xe9,0x85,0x37,0xbd,0xf0,0xa6,0x17,0x4f,0x4e,0x76,0x30,0x27,0x1e,0x9d,0x34,0x5e,0x9d,0x34,0x9e,0x9d,0x34,0xde,0x9d,0x34,0x1e,0x9e,0x34,0x5e,0x9e,0x34,0x9e,0x9e,0x34,0xde,0x9e,0x34,0x1e,0x9f,0x34,0xbe,0xee,0x3d,0x48,0x99,0xaf,0x7b,0x07,0x54,0xb6,0x83,0x2a,0xdb,0x81,0x95,0xed,0xe0,0xca,0x76,0x80,0x65,0x3b,0xc8,0xb2,0x1d,0x68,0x99,0xb7,0x65,0xf1,0xb8,0x2c,0x5e,0x97,0xc5,0xf3,0xb2,0x78,0x5f,0x16,0x0f,0xcc,0xe2,0x85,0x59,0x3c,0x31,0x8b,0x37,0x66,0xf1,0xc8,0x2c,0x5e,0x99,0xc5,0x33,0xb3,0x78,0x67,0x16,0x0f,0xcd,0xe2,0xa5,0x59,0x3c,0x35,0x8b,0xb7,0x66,0xf1,0xd8,0x2c,0x5e,0x9b,0xc5,0x73,0xb3,0x78,0x6f,0x16,0x0f,0xce,0xe2,0xc5,0x59,0x3c,0x39,0x8b,0x37,0x67,0xf1,0xe8,0x2c,0x5e,0x9d,0xc5,0xb3,0xb3,0x78,0x77,0x16,0x0f,0xcf,0xe2,0xe5,0x59,0x3c,0x3d,0x8b,0xb7,0x67,0xf1,0xf8,0x2c,0x5e,0x9f,0xc5,0xf3,0xb3,0x78,0x7f,0x16,0x0f,0xd0,0xe2,0x05,0x5a,0x3c,0x41,0x8b,0x37,0x68,0xf1,0x08,0x2d,0x5e,0xa1,0xc5,0x33,0xb4,0x78,0x87,0x16,0x0f,0xd1,0xe2,0x25,0x5a,0x3c,0x45,0x8b,0xb7,0x68,0xf1,0x18,0x2d,0x5e,0xa3,0xc5,0x73,0xb4,0x78,0x8f,0x16,0x0f,0xd2,0xe2,0x45,0x5a,0x3c,0x49,0x8b,0x37,0x69,0xf1,0x28,0x2d,0x5e,0xa5,0xc5,0xb3,0xb4,0x78,0x97,0x16,0x0f,0xd3,0xe2,0x65,0x5a,0x3c,0x4d,0x8b,0xb7,0x69,0xf1,0x38,0x2d,0x5e,0xa7,0xc5,0xf3,0xb4,0x78,0x9f,0x16,0x0f,0xd4,0xe2,0x85,0x5a,0x3c,0x51,0x8b,0x37,0x6a,0xf1,0x48,0x2d,0x5e,0xa9,0xc5,0x33,0xb5,0x78,0xa7,0x16,0x0f,0xd5,0xe2,0xa5,0x5a,0x3c,0x55,0x0b,0xb3,0x6a,0xff,0x00,0x41,0x8a,0xc7,0x41,0xe9,0x4c,0x00,0x00];

    const LONG_BODY_LINES: usize = 200;

    fn long_history_body() -> String {
        (0..LONG_BODY_LINES)
            .map(|index| {
                format!(
                    "<p>line {index} alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu 历史快照。</p>"
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// 测试工作区：与 Store 相同的 workspace-default/metadata.sqlite3 布局。
    struct TestWorkspace {
        _temp: tempfile::TempDir,
        data_root: PathBuf,
        root: PathBuf,
        conn: Connection,
    }

    impl TestWorkspace {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let data_root = temp.path().to_path_buf();
            let root = data_root.join("workspace-default");
            fs::create_dir_all(&root).unwrap();
            let conn = Connection::open(root.join("metadata.sqlite3")).unwrap();
            // 只建本切片真正查询的列；不发明 schema 列（真实列见 electron/schemaInit.ts）。
            conn.execute_batch(
                r#"
                CREATE TABLE notes (id TEXT PRIMARY KEY, kind TEXT);
                CREATE TABLE note_history (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, file_path TEXT NOT NULL,
                  content_hash TEXT NOT NULL, created_at TEXT NOT NULL, size INTEGER NOT NULL,
                  refs_json TEXT NOT NULL, ref_count INTEGER NOT NULL, protected_until TEXT
                );
                "#,
            )
            .unwrap();
            Self { _temp: temp, data_root, root, conn }
        }

        fn add_note(&self, id: &str, kind: Option<&str>) {
            self.conn
                .execute("INSERT INTO notes(id,kind) VALUES(?1,?2)", params![id, kind])
                .unwrap();
        }

        #[allow(clippy::too_many_arguments)]
        fn add_history(
            &self,
            id: i64,
            note_id: &str,
            file_path: &str,
            content_hash: &str,
            created_at: &str,
            size: i64,
            ref_count: i64,
            protected_until: Option<&str>,
        ) {
            self.conn
                .execute(
                    "INSERT INTO note_history(id,note_id,file_path,content_hash,created_at,size,refs_json,ref_count,protected_until) \
                     VALUES(?1,?2,?3,?4,?5,?6,'[]',?7,?8)",
                    params![
                        id,
                        note_id,
                        file_path,
                        content_hash,
                        created_at,
                        size,
                        ref_count,
                        protected_until
                    ],
                )
                .unwrap();
        }

        /// 写 history/{noteId}/{filename}，返回数据库里该存的相对路径。
        fn write_snapshot(&self, note_id: &str, filename: &str, bytes: &[u8]) -> String {
            let relative = format!("history/{note_id}/{filename}");
            let absolute = self.root.join(&relative);
            fs::create_dir_all(absolute.parent().unwrap()).unwrap();
            fs::write(&absolute, bytes).unwrap();
            relative
        }
    }

    /// 生成一个合法 gzip（stored block + FEXTRA/FNAME/FCOMMENT/FHCRC 全开），
    /// 用来覆盖可选头字段跳过路径与 stored block 路径。CRC16 取头部 CRC32 低 16 位。
    fn gzip_stored(payload: &[u8]) -> Vec<u8> {
        let mut out = vec![0x1f, 0x8b, 0x08, 0x02 | 0x04 | 0x08 | 0x10, 0, 0, 0, 0, 0x00, 0xff];
        out.extend_from_slice(&3u16.to_le_bytes());
        out.extend_from_slice(b"abc");
        out.extend_from_slice(b"snap.body.gz\0");
        out.extend_from_slice(b"unit test\0");
        let header_crc = (crc32(&out) & 0xffff) as u16;
        out.extend_from_slice(&header_crc.to_le_bytes());

        let chunks: Vec<&[u8]> = if payload.is_empty() {
            vec![&[][..]]
        } else {
            payload.chunks(65_535).collect()
        };
        for (index, chunk) in chunks.iter().enumerate() {
            let final_block = index + 1 == chunks.len();
            out.push(u8::from(final_block));
            let length = chunk.len() as u16;
            out.extend_from_slice(&length.to_le_bytes());
            out.extend_from_slice(&(!length).to_le_bytes());
            out.extend_from_slice(chunk);
        }
        out.extend_from_slice(&crc32(payload).to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out
    }

    #[test]
    fn normalizes_note_kind_like_the_typescript_contract() {
        for kind in ["usheet", "bitable", "board", "ink"] {
            assert_eq!(normalize_note_kind(Some(kind)), kind);
        }
        assert_eq!(normalize_note_kind(Some("doc")), "doc");
        assert_eq!(normalize_note_kind(None), "doc");
        assert_eq!(normalize_note_kind(Some("unknown")), "doc");
        assert_eq!(normalize_note_kind(Some("")), "doc");
    }

    #[test]
    fn lists_entries_in_camel_case_and_joins_kind() {
        let workspace = TestWorkspace::new();
        workspace.add_note("n1", Some("doc"));
        workspace.add_note("n2", Some("usheet"));
        workspace.add_note("n3", Some("weird"));
        workspace.add_note("n4", None);
        workspace.add_history(
            1,
            "n1",
            "history/n1/old.body.gz",
            "hash-old",
            "2026-01-01T00:00:00.000Z",
            11,
            1,
            None,
        );
        workspace.add_history(
            2,
            "n1",
            "history/n1/new.body.gz",
            "hash-new",
            "2026-02-02T00:00:00.000Z",
            22,
            3,
            Some("2026-03-01T00:00:00.000Z"),
        );
        workspace.add_history(
            3,
            "n2",
            "history/n2/sheet.body.gz",
            "hash-sheet",
            "2026-02-03T00:00:00.000Z",
            33,
            0,
            None,
        );
        workspace.add_history(
            4,
            "n3",
            "history/n3/weird.body.gz",
            "hash-weird",
            "2026-02-04T00:00:00.000Z",
            44,
            0,
            None,
        );
        workspace.add_history(
            5,
            "n4",
            "history/n4/null.body.gz",
            "hash-null",
            "2026-02-05T00:00:00.000Z",
            55,
            0,
            None,
        );

        let entries = list_note_history(&workspace.conn, "n1").unwrap();
        assert_eq!(entries.len(), 2);
        // created_at DESC：新的在前。
        assert_eq!(entries[0].id, 2);
        assert_eq!(entries[0].size, 22);
        assert_eq!(entries[0].content_hash, "hash-new");
        assert_eq!(entries[0].ref_count, 3);
        assert_eq!(entries[0].file_path, "history/n1/new.body.gz");
        assert_eq!(entries[0].protected_until.as_deref(), Some("2026-03-01T00:00:00.000Z"));
        assert_eq!(entries[0].kind, "doc");
        assert_eq!(entries[1].id, 1);
        assert_eq!(entries[1].protected_until, None);

        // camelCase 契约：字段名必须与 src/lib/native.ts 的 NoteHistoryEntry 一致，
        // protectedUntil 即使为 null 也必须出现（不能 skip_serializing_if）。
        let json = serde_json::to_value(&entries[0]).unwrap();
        assert_eq!(json["id"], 2);
        assert_eq!(json["createdAt"], "2026-02-02T00:00:00.000Z");
        assert_eq!(json["size"], 22);
        assert_eq!(json["contentHash"], "hash-new");
        assert_eq!(json["refCount"], 3);
        assert_eq!(json["filePath"], "history/n1/new.body.gz");
        assert_eq!(json["protectedUntil"], "2026-03-01T00:00:00.000Z");
        assert_eq!(json["kind"], "doc");
        let object = json.as_object().unwrap();
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "contentHash",
                "createdAt",
                "filePath",
                "id",
                "kind",
                "protectedUntil",
                "refCount",
                "size"
            ]
        );
        let null_json = serde_json::to_value(&entries[1]).unwrap();
        assert!(null_json["protectedUntil"].is_null());

        assert_eq!(list_note_history(&workspace.conn, "n2").unwrap()[0].kind, "usheet");
        assert_eq!(list_note_history(&workspace.conn, "n3").unwrap()[0].kind, "doc");
        assert_eq!(list_note_history(&workspace.conn, "n4").unwrap()[0].kind, "doc");
        assert!(list_note_history(&workspace.conn, "missing").unwrap().is_empty());
    }

    #[test]
    fn reads_gzip_snapshots_for_all_deflate_block_kinds() {
        let workspace = TestWorkspace::new();
        workspace.add_note("n1", Some("doc"));
        workspace.add_note("n2", Some("usheet"));

        let tiny_path = workspace.write_snapshot("n1", "fixed.body.gz", GZIP_FIXED_TINY);
        workspace.add_history(
            1,
            "n1",
            &tiny_path,
            "hash-tiny",
            "2026-01-01T00:00:00.000Z",
            GZIP_FIXED_TINY.len() as i64,
            0,
            None,
        );

        let cjk_payload = "<p>历史快照 你好</p>";
        let stored = gzip_stored(cjk_payload.as_bytes());
        let stored_path = workspace.write_snapshot("n1", "stored.body.gz", &stored);
        workspace.add_history(
            2,
            "n1",
            &stored_path,
            "hash-cjk",
            "2026-01-02T00:00:00.000Z",
            stored.len() as i64,
            0,
            None,
        );

        let dynamic_path = workspace.write_snapshot("n2", "dynamic.body.gz", GZIP_DYNAMIC_LONG);
        workspace.add_history(
            3,
            "n2",
            &dynamic_path,
            "hash-long",
            "2026-01-03T00:00:00.000Z",
            GZIP_DYNAMIC_LONG.len() as i64,
            0,
            None,
        );

        let tiny = read_history_snapshot(&workspace.conn, &workspace.root, 1).unwrap();
        assert_eq!(tiny.content, "<p>history v1</p>");
        assert_eq!(tiny.kind, "doc");
        assert_eq!(tiny.created_at, "2026-01-01T00:00:00.000Z");
        assert_eq!(tiny.content_hash, "hash-tiny");

        // 中文 fixed 样本单独走一次解码，确认多字节 UTF-8 不被破坏。
        assert_eq!(
            gunzip(GZIP_FIXED_CJK).unwrap(),
            cjk_payload.as_bytes().to_vec()
        );

        let cjk = read_history_snapshot(&workspace.conn, &workspace.root, 2).unwrap();
        assert_eq!(cjk.content, cjk_payload);
        assert_eq!(cjk.kind, "doc");

        let long = read_history_snapshot(&workspace.conn, &workspace.root, 3).unwrap();
        assert_eq!(long.content, long_history_body());
        assert_eq!(long.kind, "usheet");
    }

    #[test]
    fn decodes_empty_and_multi_block_stored_streams() {
        // 空正文：gzip 也要能读（空笔记/空快照不能当成损坏）。
        assert_eq!(gunzip(&gzip_stored(b"")).unwrap(), Vec::<u8>::new());
        // >65535B 走多个 stored block，覆盖块循环与每块对齐。
        let payload = vec![b'x'; 70_000];
        assert_eq!(gunzip(&gzip_stored(&payload)).unwrap(), payload);
    }

    #[test]
    fn reports_missing_corrupt_and_unsafe_snapshots() {
        let workspace = TestWorkspace::new();
        workspace.add_note("n1", Some("doc"));
        workspace.add_history(
            1,
            "n1",
            "history/n1/missing.body.gz",
            "hash-missing",
            "2026-01-01T00:00:00.000Z",
            10,
            0,
            None,
        );
        let corrupt_path = workspace.write_snapshot("n1", "corrupt.body.gz", b"definitely not gzip");
        workspace.add_history(
            2,
            "n1",
            &corrupt_path,
            "hash-corrupt",
            "2026-01-02T00:00:00.000Z",
            19,
            0,
            None,
        );
        workspace.add_history(
            3,
            "n1",
            "../escape.body.gz",
            "hash-escape",
            "2026-01-03T00:00:00.000Z",
            10,
            0,
            None,
        );

        let missing = read_history_snapshot(&workspace.conn, &workspace.root, 1).unwrap_err();
        assert!(
            matches!(missing, HistoryError::SnapshotFileMissing(_)),
            "{missing}"
        );
        assert!(missing.to_string().contains("missing.body.gz"));

        let corrupt = read_history_snapshot(&workspace.conn, &workspace.root, 2).unwrap_err();
        assert!(matches!(corrupt, HistoryError::CorruptSnapshot(_)), "{corrupt}");

        let unsafe_path = read_history_snapshot(&workspace.conn, &workspace.root, 3).unwrap_err();
        assert!(
            matches!(unsafe_path, HistoryError::InvalidFilePath(_)),
            "{unsafe_path}"
        );

        let unknown = read_history_snapshot(&workspace.conn, &workspace.root, 999).unwrap_err();
        assert!(matches!(unknown, HistoryError::NotFound(_)), "{unknown}");
    }

    #[test]
    fn detects_corrupt_gzip_trailer() {
        let workspace = TestWorkspace::new();
        workspace.add_note("n1", Some("doc"));
        let mut broken = GZIP_FIXED_TINY.to_vec();
        let last = broken.len() - 1;
        broken[last] ^= 0xff; // 破坏 ISIZE
        let path = workspace.write_snapshot("n1", "broken.body.gz", &broken);
        workspace.add_history(
            1,
            "n1",
            &path,
            "hash-broken",
            "2026-01-01T00:00:00.000Z",
            broken.len() as i64,
            0,
            None,
        );
        let error = read_history_snapshot(&workspace.conn, &workspace.root, 1).unwrap_err();
        assert!(matches!(error, HistoryError::CorruptSnapshot(_)), "{error}");
    }

    #[test]
    fn stats_sum_snapshot_count_and_gzip_bytes() {
        let workspace = TestWorkspace::new();
        workspace.add_note("n1", Some("doc"));
        workspace.add_history(
            1,
            "n1",
            "history/n1/a.body.gz",
            "h1",
            "2026-01-01T00:00:00.000Z",
            10,
            0,
            None,
        );
        workspace.add_history(
            2,
            "n1",
            "history/n1/b.body.gz",
            "h2",
            "2026-01-02T00:00:00.000Z",
            20,
            0,
            None,
        );
        workspace.add_history(
            3,
            "n1",
            "history/n1/c.body.gz",
            "h3",
            "2026-01-03T00:00:00.000Z",
            5,
            0,
            None,
        );
        let stats = history_stats(&workspace.conn).unwrap();
        assert_eq!(stats.snapshot_count, 3);
        assert_eq!(stats.total_bytes, 35);
    }

    #[test]
    fn store_history_read_extension_reads_real_workspace() {
        let workspace = TestWorkspace::new();
        workspace.add_note("n1", Some("doc"));
        let path = workspace.write_snapshot("n1", "one.body.gz", GZIP_FIXED_TINY);
        workspace.add_history(
            1,
            "n1",
            &path,
            "hash-one",
            "2026-01-01T00:00:00.000Z",
            GZIP_FIXED_TINY.len() as i64,
            0,
            None,
        );

        let store = Store::open(&workspace.data_root).unwrap();
        let history = store.history_store().unwrap();
        let entries = history.list_note_history("n1").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, 1);
        let snapshot = history.read_history_snapshot(1).unwrap();
        assert_eq!(snapshot.content, "<p>history v1</p>");
        assert_eq!(snapshot.kind, "doc");
        let stats = history.stats().unwrap();
        assert_eq!(stats.snapshot_count, 1);
        assert_eq!(stats.total_bytes, GZIP_FIXED_TINY.len() as i64);
    }
}
