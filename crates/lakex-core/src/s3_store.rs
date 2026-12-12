//! S3 v3 只读核心（rust-s3 适配 + 协议 key/gzip 判据的 Rust 侧单一来源）。
//!
//! 边界（docs/TAURI-MIGRATION.md §1/§3、AGENTS §4「S3 协议 v3」）：
//! - **只读**：pointer、lake 索引、小记索引、资产声明、任意对象（正文/附件）；
//! - 不做合并、不做发布、不写对象；写平面（取锁/写 pointer/写索引）留给后续切片；
//! - 不依赖 Tauri / UI；配置来自调用方（Tauri 设置层负责默认值与密钥解密）；
//! - key 布局与 gzip 判据照抄 TS oracle（src/core/s3v3/protocol/s3v3Keys.ts）：
//!   仅 meta/ 与 quick-notes/meta/ 的**元数据对象**是 gzip；正文/附件即使字节恰好以
//!   1f 8b 开头也**绝不**解压（TS P0 事故：按魔数判定会打坏附件）；
//! - **canonical JSON 是不透明字节**：索引/声明读出来必须原样交给上层，禁止解析后重序列化
//!   （重序列化会改变 commit hash；Rust canonicalJson 与 TS oracle 对拍是迁移阶段 5 的事）。
//!
//! 注册方式（本文件之外由 owner 改 crates/lakex-core/src/lib.rs）：
//! - 添加 `mod s3_store;`
//! - 添加 `pub use s3_store::*;`
//!
//! 注意：这里刻意不写缩进代码块，否则 rustdoc 会把它当 doctest 编译。

use std::future::Future;

use s3::bucket::Bucket;
use s3::creds::Credentials;
use s3::Region;
use serde::{Deserialize, Serialize};

/// pointer 版本（与 TS S3V3_POINTER_VERSION 一致）。
pub const S3V3_POINTER_VERSION: u32 = 3;
/// 云端唯一可变小对象。
pub const S3V3_POINTER_KEY: &str = "meta/pointer.json";
/// 元数据对象解压后的硬上限（与 TS S3V3_MAX_INDEX_BYTES 同口径，防 zip bomb）。
pub const MAX_METADATA_BYTES: usize = 64 * 1024 * 1024;

const MAX_KEY_LEN: usize = 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

/// S3 连接配置（纯数据；不含 Tauri/UI，密钥解密由调用方完成后再传进来）。
///
/// TS 侧字段映射：accessKey 取自 accessKeyId、secretKey 取自 secretAccessKey、
/// pathStyle 取自 forcePathStyle；prefix 允许为空（无前缀）或任意安全相对前缀。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Config {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    #[serde(default)]
    pub prefix: String,
    pub access_key: String,
    pub secret_key: String,
    #[serde(default)]
    pub path_style: bool,
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

#[derive(Debug, thiserror::Error)]
pub enum S3StoreError {
    #[error("S3 配置不完整: {0}")]
    InvalidConfig(String),
    #[error("非法 S3 key: {0}")]
    InvalidKey(String),
    #[error("非法路径段: {0}")]
    InvalidSegment(String),
    #[error("credentials: {0}")]
    Credentials(#[from] s3::creds::error::CredentialsError),
    #[error("s3: {0}")]
    S3(#[from] s3::error::S3Error),
    #[error("HTTP {0}: {1}")]
    Http(u16, String),
    #[error("pointer 非法: {0}")]
    InvalidPointer(String),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("gzip: {0}")]
    Gzip(String),
    #[error("对象过大: {actual} 字节（上限 {limit}）")]
    TooLarge { actual: usize, limit: usize },
}

// ---------------------------------------------------------------------------
// 协议 key（与 TS s3v3Keys.ts 同布局；Rust 侧即唯一来源）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum S3Space {
    Lake,
    QuickNotes,
}

impl S3Space {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lake => "lake",
            Self::QuickNotes => "quickNotes",
        }
    }
}

/// gzip 判据：**只看 key，不看魔数**。rel 是去掉前缀后的相对 key。
pub fn is_gzip_metadata_key(rel: &str) -> bool {
    rel.starts_with("meta/") || rel.starts_with("quick-notes/meta/")
}

/// 前缀归一化：去掉首尾 /，非空时补一个结尾 /（与 TS S3v3S3Remote 的构造一致）。
pub fn normalize_prefix(prefix: &str) -> String {
    let trimmed = prefix.trim_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}/")
    }
}

/// 拼接「前缀 + 相对 key」；rel 为空表示查询/列举前缀本身。
pub fn join_key(prefix: &str, rel: &str) -> Result<String, S3StoreError> {
    let prefix = normalize_prefix(prefix);
    if rel.is_empty() {
        if prefix.is_empty() {
            return Ok(String::new());
        }
        assert_safe_key(&prefix)?;
        return Ok(prefix);
    }
    let key = format!("{prefix}{rel}");
    assert_safe_key(&key)?;
    Ok(key)
}

/// v3 key 段白名单（镜像 TS isValidSafeSegment：isSafePathSegment + [A-Za-z0-9._-]）。
pub fn is_safe_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment.contains('/')
        && !segment.contains('\\')
        && !segment.chars().any(char::is_control)
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// v3 整条 key 校验：字符集 [A-Za-z0-9._/-]、无空段、无 . / .. 段、长度上限。
///
/// 比 TS assertSafeS3Key 额外拒绝 . 与 .. 段（Rust 是信任边界；协议 key 不会出现）。
pub fn is_safe_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_KEY_LEN
        && !key.starts_with('/')
        && !key.contains("//")
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/'))
        && key.split('/').all(|segment| segment != "." && segment != "..")
}

pub fn assert_safe_segment(segment: &str) -> Result<(), S3StoreError> {
    if is_safe_segment(segment) {
        Ok(())
    } else {
        Err(S3StoreError::InvalidSegment(segment.to_string()))
    }
}

pub fn assert_safe_key(key: &str) -> Result<(), S3StoreError> {
    if is_safe_key(key) {
        Ok(())
    } else {
        Err(S3StoreError::InvalidKey(key.to_string()))
    }
}

pub fn index_key(space: S3Space, commit: &str) -> Result<String, S3StoreError> {
    assert_safe_segment(commit)?;
    let key = match space {
        S3Space::Lake => format!("meta/index/{commit}.json"),
        S3Space::QuickNotes => format!("quick-notes/meta/index/{commit}.json"),
    };
    assert_safe_key(&key)?;
    Ok(key)
}

pub fn declaration_key(
    space: S3Space,
    id: &str,
    decl_hash: &str,
) -> Result<String, S3StoreError> {
    assert_safe_segment(id)?;
    assert_safe_segment(decl_hash)?;
    let key = match space {
        S3Space::Lake => format!("meta/assets/{id}/{decl_hash}.json"),
        S3Space::QuickNotes => format!("quick-notes/meta/assets/{id}/{decl_hash}.json"),
    };
    assert_safe_key(&key)?;
    Ok(key)
}

pub fn lake_body_key(note_id: &str, content_hash: &str) -> Result<String, S3StoreError> {
    assert_safe_segment(note_id)?;
    assert_safe_segment(content_hash)?;
    let key = format!("objects/{note_id}-{content_hash}.lake");
    assert_safe_key(&key)?;
    Ok(key)
}

pub fn quick_note_body_key(content_hash: &str) -> Result<String, S3StoreError> {
    assert_safe_segment(content_hash)?;
    let key = format!("quick-notes/objects/{content_hash}.qnote");
    assert_safe_key(&key)?;
    Ok(key)
}

pub fn lake_asset_key(note_id: &str, filename: &str) -> Result<String, S3StoreError> {
    assert_safe_segment(note_id)?;
    assert_safe_segment(filename)?;
    let key = format!("assets/{note_id}/{filename}");
    assert_safe_key(&key)?;
    Ok(key)
}

pub fn quick_note_asset_key(quick_note_id: &str, filename: &str) -> Result<String, S3StoreError> {
    assert_safe_segment(quick_note_id)?;
    assert_safe_segment(filename)?;
    let key = format!("quick-notes/assets/{quick_note_id}/{filename}");
    assert_safe_key(&key)?;
    Ok(key)
}

// ---------------------------------------------------------------------------
// 读取结果类型
// ---------------------------------------------------------------------------

/// 读到的对象：key 是相对 key（不含前缀），bytes 已按 key 规则解压。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct S3RawObject {
    pub key: String,
    pub bytes: Vec<u8>,
}

/// 列出的对象（keys/sizes；key 相对 key）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3ObjectInfo {
    pub key: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_modified: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct S3PointerCommit {
    pub commit: String,
}

/// 云端唯一可变小对象 meta/pointer.json（v3，与 TS S3v3Pointer 同构）。
///
/// 注意：这里只用于**读取**；写 pointer 时必须由写平面按固定字段顺序序列化。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Pointer {
    pub v: u32,
    pub epoch: String,
    pub generation: u64,
    pub lake: S3PointerCommit,
    pub quick_notes: S3PointerCommit,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
}

/// pointer 结构/取值校验（镜像 TS validatePointer）。
pub fn validate_pointer(pointer: &S3Pointer) -> Result<(), S3StoreError> {
    if pointer.v != S3V3_POINTER_VERSION {
        return Err(S3StoreError::InvalidPointer(format!(
            "pointer 版本不兼容: {}",
            pointer.v
        )));
    }
    if !is_uuid(&pointer.epoch) {
        return Err(S3StoreError::InvalidPointer(format!(
            "pointer epoch 非法: {}",
            pointer.epoch
        )));
    }
    if pointer.generation > MAX_SAFE_INTEGER {
        return Err(S3StoreError::InvalidPointer(format!(
            "pointer generation 非法: {}",
            pointer.generation
        )));
    }
    if !is_hash64(&pointer.lake.commit) {
        return Err(S3StoreError::InvalidPointer(
            "pointer lake.commit 非法".into(),
        ));
    }
    if !is_hash64(&pointer.quick_notes.commit) {
        return Err(S3StoreError::InvalidPointer(
            "pointer quickNotes.commit 非法".into(),
        ));
    }
    if pointer.created_at.is_empty() {
        return Err(S3StoreError::InvalidPointer(
            "pointer createdAt 非法".into(),
        ));
    }
    Ok(())
}

fn is_hash64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        match index {
            8 | 13 | 18 | 23 => {
                if *byte != b'-' {
                    return false;
                }
            }
            _ => {
                if !byte.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    matches!(bytes[14], b'1'..=b'5')
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

// ---------------------------------------------------------------------------
// gzip（仅元数据对象；无损 inflate，不引入新依赖）
// ---------------------------------------------------------------------------

fn gzip_flag(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b
}

/// 按 key 规则解码对象：元数据 key + gzip 魔数 ⇒ 解压；其余一律原样返回。
pub fn decode_object_bytes(rel: &str, bytes: Vec<u8>) -> Result<Vec<u8>, S3StoreError> {
    if is_gzip_metadata_key(rel) && gzip_flag(&bytes) {
        return gzip::decompress(&bytes, MAX_METADATA_BYTES);
    }
    Ok(bytes)
}

mod gzip {
    use super::S3StoreError;

    const FLAG_FHCRC: u8 = 0x02;
    const FLAG_FEXTRA: u8 = 0x04;
    const FLAG_FNAME: u8 = 0x08;
    const FLAG_FCOMMENT: u8 = 0x10;
    const METHOD_DEFLATE: u8 = 8;

    const LENGTH_BASE: [u16; 29] = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
        131, 163, 195, 227, 258,
    ];
    const LENGTH_EXTRA: [u8; 29] = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ];
    const DIST_BASE: [u16; 30] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
        2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ];
    const DIST_EXTRA: [u8; 30] = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12,
        13, 13,
    ];
    const CODE_LENGTH_ORDER: [usize; 19] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ];

    fn truncated() -> S3StoreError {
        S3StoreError::Gzip("gzip 数据被截断".into())
    }

    fn malformed(reason: &str) -> S3StoreError {
        S3StoreError::Gzip(reason.to_string())
    }

    /// 解 RFC 1952 gzip（member 内为 RFC 1951 deflate）；校验 CRC32/ISIZE，输出上限 limit。
    pub(super) fn decompress(input: &[u8], limit: usize) -> Result<Vec<u8>, S3StoreError> {
        if input.len() < 18 {
            return Err(truncated());
        }
        if input[0] != 0x1f || input[1] != 0x8b {
            return Err(malformed("不是 gzip 数据"));
        }
        if input[2] != METHOD_DEFLATE {
            return Err(malformed("不支持的 gzip 压缩方法"));
        }
        let flags = input[3];
        let mut pos = 10usize;
        if flags & FLAG_FEXTRA != 0 {
            if pos + 2 > input.len() {
                return Err(truncated());
            }
            let extra_len = u16::from_le_bytes([input[pos], input[pos + 1]]) as usize;
            pos += 2;
            if pos + extra_len > input.len() {
                return Err(truncated());
            }
            pos += extra_len;
        }
        if flags & FLAG_FNAME != 0 {
            pos = skip_zero_terminated(input, pos)?;
        }
        if flags & FLAG_FCOMMENT != 0 {
            pos = skip_zero_terminated(input, pos)?;
        }
        if flags & FLAG_FHCRC != 0 {
            if pos + 2 > input.len() {
                return Err(truncated());
            }
            pos += 2;
        }

        let tail = &input[pos..];
        if tail.len() < 9 {
            return Err(truncated());
        }
        let data_len = tail.len() - 8;
        let deflate = &tail[..data_len];
        if deflate.is_empty() {
            return Err(truncated());
        }
        let expected_crc = u32::from_le_bytes([
            tail[data_len],
            tail[data_len + 1],
            tail[data_len + 2],
            tail[data_len + 3],
        ]);
        let expected_isize = u32::from_le_bytes([
            tail[data_len + 4],
            tail[data_len + 5],
            tail[data_len + 6],
            tail[data_len + 7],
        ]);

        let out = inflate(deflate, limit)?;
        if out.len() as u32 != expected_isize {
            return Err(malformed("gzip ISIZE 与实际长度不符"));
        }
        if crc32(&out) != expected_crc {
            return Err(malformed("gzip CRC32 不符"));
        }
        Ok(out)
    }

    fn skip_zero_terminated(input: &[u8], mut pos: usize) -> Result<usize, S3StoreError> {
        while pos < input.len() {
            if input[pos] == 0 {
                return Ok(pos + 1);
            }
            pos += 1;
        }
        Err(truncated())
    }

    struct BitReader<'a> {
        data: &'a [u8],
        pos: usize,
        buffer: u32,
        count: u32,
    }

    impl<'a> BitReader<'a> {
        fn new(data: &'a [u8]) -> Self {
            Self { data, pos: 0, buffer: 0, count: 0 }
        }

        /// 读 need（0..=16）位，LSB 优先。
        fn bits(&mut self, need: u32) -> Result<u32, S3StoreError> {
            let mut value = self.buffer;
            while self.count < need {
                let Some(byte) = self.data.get(self.pos) else {
                    return Err(truncated());
                };
                value |= (*byte as u32) << self.count;
                self.pos += 1;
                self.count += 8;
            }
            self.buffer = value >> need;
            self.count -= need;
            Ok(value & ((1u32 << need) - 1))
        }

        /// 丢弃当前字节剩余位（stored 块与块头按字节对齐）。
        fn align(&mut self) {
            self.buffer = 0;
            self.count = 0;
        }

        fn read_aligned_byte(&mut self) -> Result<u8, S3StoreError> {
            let Some(byte) = self.data.get(self.pos) else {
                return Err(truncated());
            };
            self.pos += 1;
            Ok(*byte)
        }

        fn read_u16_le(&mut self) -> Result<u16, S3StoreError> {
            let low = self.read_aligned_byte()?;
            let high = self.read_aligned_byte()?;
            Ok(u16::from_le_bytes([low, high]))
        }
    }

    struct Huffman {
        count: [u16; 16],
        symbol: Vec<u16>,
    }

    impl Huffman {
        /// 由码长构造 canonical 码表（zlib puff 口径：超订报错，不完整码允许）。
        fn build(lengths: &[u8]) -> Result<Self, S3StoreError> {
            let mut count = [0u16; 16];
            for &length in lengths {
                if length as usize >= 16 {
                    return Err(malformed("Huffman 码长非法"));
                }
                count[length as usize] += 1;
            }
            let mut left: i32 = 1;
            for length in 1..16 {
                left <<= 1;
                left -= count[length] as i32;
                if left < 0 {
                    return Err(malformed("Huffman 码表超订"));
                }
            }
            let mut offsets = [0u16; 16];
            for length in 1..15 {
                offsets[length + 1] = offsets[length] + count[length];
            }
            let mut symbol = vec![0u16; lengths.len()];
            for (value, &length) in lengths.iter().enumerate() {
                if length != 0 {
                    let slot = offsets[length as usize] as usize;
                    if slot >= symbol.len() {
                        return Err(malformed("Huffman 码表越界"));
                    }
                    symbol[slot] = value as u16;
                    offsets[length as usize] += 1;
                }
            }
            Ok(Self { count, symbol })
        }

        fn decode(&self, bits: &mut BitReader<'_>) -> Result<u16, S3StoreError> {
            let mut code: i32 = 0;
            let mut first: i32 = 0;
            let mut index: i32 = 0;
            for length in 1..=15 {
                code |= bits.bits(1)? as i32;
                let count = self.count[length] as i32;
                if code - first < count {
                    let position = index + (code - first);
                    if position < 0 || position as usize >= self.symbol.len() {
                        return Err(malformed("Huffman 码表越界"));
                    }
                    return Ok(self.symbol[position as usize]);
                }
                index += count;
                first = (first + count) << 1;
                code <<= 1;
            }
            Err(malformed("Huffman 码非法"))
        }
    }

    fn inflate(data: &[u8], limit: usize) -> Result<Vec<u8>, S3StoreError> {
        let mut bits = BitReader::new(data);
        let mut out = Vec::new();
        loop {
            let last = bits.bits(1)?;
            let block_type = bits.bits(2)?;
            match block_type {
                0 => stored_block(&mut bits, &mut out, limit)?,
                1 => {
                    let (literal, distance) = fixed_tables()?;
                    inflate_codes(&mut bits, &mut out, &literal, &distance, limit)?;
                }
                2 => {
                    let (literal, distance) = dynamic_tables(&mut bits)?;
                    inflate_codes(&mut bits, &mut out, &literal, &distance, limit)?;
                }
                _ => return Err(malformed("deflate 块类型非法")),
            }
            if last == 1 {
                break;
            }
        }
        Ok(out)
    }

    fn stored_block(
        bits: &mut BitReader<'_>,
        out: &mut Vec<u8>,
        limit: usize,
    ) -> Result<(), S3StoreError> {
        bits.align();
        let len = bits.read_u16_le()? as usize;
        let nlen = bits.read_u16_le()? as usize;
        if len != (!nlen & 0xffff) {
            return Err(malformed("stored 块长度校验失败"));
        }
        let start = bits.pos;
        let end = start + len;
        if end > bits.data.len() {
            return Err(truncated());
        }
        if out.len() + len > limit {
            return Err(S3StoreError::TooLarge { actual: out.len() + len, limit });
        }
        out.extend_from_slice(&bits.data[start..end]);
        bits.pos = end;
        Ok(())
    }

    fn fixed_tables() -> Result<(Huffman, Huffman), S3StoreError> {
        let mut lengths = [0u8; 288];
        for (index, slot) in lengths.iter_mut().enumerate() {
            *slot = match index {
                0..=143 => 8,
                144..=255 => 9,
                256..=279 => 7,
                _ => 8,
            };
        }
        let distance_lengths = [5u8; 30];
        Ok((Huffman::build(&lengths)?, Huffman::build(&distance_lengths)?))
    }

    fn dynamic_tables(bits: &mut BitReader<'_>) -> Result<(Huffman, Huffman), S3StoreError> {
        let literal_count = bits.bits(5)? as usize + 257;
        let distance_count = bits.bits(5)? as usize + 1;
        let code_length_count = bits.bits(4)? as usize + 4;
        if literal_count > 286 || distance_count > 30 {
            return Err(malformed("deflate 动态码表数量非法"));
        }
        let mut code_lengths = [0u8; 19];
        for index in 0..code_length_count {
            code_lengths[CODE_LENGTH_ORDER[index]] = bits.bits(3)? as u8;
        }
        let code_length_code = Huffman::build(&code_lengths)?;

        let total = literal_count + distance_count;
        let mut lengths = [0u8; 320];
        let mut index = 0usize;
        while index < total {
            let symbol = code_length_code.decode(bits)?;
            match symbol {
                0..=15 => {
                    lengths[index] = symbol as u8;
                    index += 1;
                }
                16 => {
                    if index == 0 {
                        return Err(malformed("deflate 重复码缺少前值"));
                    }
                    let value = lengths[index - 1];
                    let repeat = 3 + bits.bits(2)? as usize;
                    if index + repeat > total {
                        return Err(malformed("deflate 码长重复越界"));
                    }
                    for _ in 0..repeat {
                        lengths[index] = value;
                        index += 1;
                    }
                }
                17 => {
                    let repeat = 3 + bits.bits(3)? as usize;
                    if index + repeat > total {
                        return Err(malformed("deflate 零码重复越界"));
                    }
                    index += repeat;
                }
                18 => {
                    let repeat = 11 + bits.bits(7)? as usize;
                    if index + repeat > total {
                        return Err(malformed("deflate 长零码重复越界"));
                    }
                    index += repeat;
                }
                _ => return Err(malformed("deflate 码长符号非法")),
            }
        }
        let literal = Huffman::build(&lengths[..literal_count])?;
        let distance = Huffman::build(&lengths[literal_count..total])?;
        Ok((literal, distance))
    }

    fn inflate_codes(
        bits: &mut BitReader<'_>,
        out: &mut Vec<u8>,
        literal: &Huffman,
        distance: &Huffman,
        limit: usize,
    ) -> Result<(), S3StoreError> {
        loop {
            let symbol = literal.decode(bits)? as usize;
            if symbol < 256 {
                if out.len() + 1 > limit {
                    return Err(S3StoreError::TooLarge { actual: out.len() + 1, limit });
                }
                out.push(symbol as u8);
            } else if symbol == 256 {
                return Ok(());
            } else {
                let length_index = symbol - 257;
                if length_index >= LENGTH_BASE.len() {
                    return Err(malformed("deflate 长度码非法"));
                }
                let length = LENGTH_BASE[length_index] as usize
                    + bits.bits(LENGTH_EXTRA[length_index] as u32)? as usize;
                let distance_symbol = distance.decode(bits)? as usize;
                if distance_symbol >= DIST_BASE.len() {
                    return Err(malformed("deflate 距离码非法"));
                }
                let back = DIST_BASE[distance_symbol] as usize
                    + bits.bits(DIST_EXTRA[distance_symbol] as u32)? as usize;
                if back > out.len() {
                    return Err(malformed("deflate 距离超出已解压数据"));
                }
                if out.len() + length > limit {
                    return Err(S3StoreError::TooLarge { actual: out.len() + length, limit });
                }
                let start = out.len() - back;
                for offset in 0..length {
                    let byte = out[start + offset];
                    out.push(byte);
                }
            }
        }
    }

    const fn crc32_table() -> [u32; 256] {
        let mut table = [0u32; 256];
        let mut index = 0usize;
        while index < 256 {
            let mut value = index as u32;
            let mut bit = 0;
            while bit < 8 {
                value = if value & 1 != 0 {
                    0xedb8_8320 ^ (value >> 1)
                } else {
                    value >> 1
                };
                bit += 1;
            }
            table[index] = value;
            index += 1;
        }
        table
    }

    const CRC32_TABLE: [u32; 256] = crc32_table();

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = 0xffff_ffffu32;
        for &byte in bytes {
            crc = CRC32_TABLE[((crc ^ byte as u32) & 0xff) as usize] ^ (crc >> 8);
        }
        crc ^ 0xffff_ffff
    }
}

// ---------------------------------------------------------------------------
// 传输抽象（生产 = S3Store；单测 = 内存假实现，不触网）
// ---------------------------------------------------------------------------

struct RawListEntry {
    key: String,
    size: u64,
    last_modified: Option<String>,
}

/// 最小只读对象端口。方法保持 async（Tauri 侧 await）。
trait ObjectSource {
    fn get(&self, key: &str) -> impl Future<Output = Result<Option<Vec<u8>>, S3StoreError>> + Send;
    fn list(&self, prefix: &str) -> impl Future<Output = Result<Vec<RawListEntry>, S3StoreError>> + Send;
}

// ---------------------------------------------------------------------------
// S3Store
// ---------------------------------------------------------------------------

/// v3 只读 S3 存储。
pub struct S3Store {
    config: S3Config,
    prefix: String,
    bucket: Box<Bucket>,
}

impl S3Store {
    /// 打开 bucket（rust-s3）。不做网络请求；连接失败在首次读取时暴露。
    ///
    /// endpoint 缺 scheme 时补 https://；prefix 首尾 / 会被归一化。
    pub fn open(config: S3Config) -> Result<Self, S3StoreError> {
        let endpoint = normalize_endpoint(&config.endpoint);
        if endpoint.is_empty() || endpoint == "https://" {
            return Err(S3StoreError::InvalidConfig("endpoint 不能为空".into()));
        }
        let bucket_name = config.bucket.trim();
        if bucket_name.is_empty() {
            return Err(S3StoreError::InvalidConfig("bucket 不能为空".into()));
        }
        let region_name = config.region.trim();
        if region_name.is_empty() {
            return Err(S3StoreError::InvalidConfig("region 不能为空".into()));
        }
        if config.access_key.is_empty() {
            return Err(S3StoreError::InvalidConfig("accessKey 不能为空".into()));
        }
        if config.secret_key.is_empty() {
            return Err(S3StoreError::InvalidConfig("secretKey 不能为空".into()));
        }
        let prefix = normalize_prefix(&config.prefix);
        if !prefix.is_empty() {
            assert_safe_key(&prefix)?;
        }

        let credentials = Credentials::new(
            Some(&config.access_key),
            Some(&config.secret_key),
            None,
            None,
            None,
        )?;
        let region = Region::Custom { region: region_name.to_string(), endpoint };
        let bucket = Bucket::new(bucket_name, region, credentials)?;
        let bucket = if config.path_style {
            bucket.with_path_style()
        } else {
            bucket
        };
        Ok(Self { config, prefix, bucket })
    }

    pub fn config(&self) -> &S3Config {
        &self.config
    }

    /// 归一化后的前缀（空串或 xxx/）。
    pub fn prefix(&self) -> &str {
        &self.prefix
    }

    /// 前缀 + 相对 key 的完整云端 key。
    pub fn key(&self, rel: &str) -> Result<String, S3StoreError> {
        join_key(&self.prefix, rel)
    }

    /// 读 meta/pointer.json；不存在返回 None。
    pub async fn read_pointer(&self) -> Result<Option<S3Pointer>, S3StoreError> {
        read_pointer_from(self, &self.prefix).await
    }

    /// 读 lake 索引：返回**解压后的原始字节**（不解析、不重序列化）。
    pub async fn read_lake_index(&self, commit: &str) -> Result<Option<S3RawObject>, S3StoreError> {
        read_index_from(self, &self.prefix, S3Space::Lake, commit).await
    }

    /// 读小记索引：返回**解压后的原始字节**（不解析、不重序列化）。
    pub async fn read_quick_notes_index(
        &self,
        commit: &str,
    ) -> Result<Option<S3RawObject>, S3StoreError> {
        read_index_from(self, &self.prefix, S3Space::QuickNotes, commit).await
    }

    /// 读资产声明：返回**解压后的原始字节**（不解析、不重序列化）。
    pub async fn read_asset_declaration(
        &self,
        space: S3Space,
        id: &str,
        decl_hash: &str,
    ) -> Result<Option<S3RawObject>, S3StoreError> {
        read_declaration_from(self, &self.prefix, space, id, decl_hash).await
    }

    /// 读任意相对 key（正文 / 附件 / 其它对象）；gzip 判据仍按 key 规则。
    pub async fn read_object(&self, rel: &str) -> Result<Option<S3RawObject>, S3StoreError> {
        read_rel_object_from(self, &self.prefix, rel).await
    }

    /// 列举前缀下全部对象（ListObjectsV2，递归、自动翻页）；key 已去掉前缀。
    pub async fn list_prefix(&self, rel_prefix: &str) -> Result<Vec<S3ObjectInfo>, S3StoreError> {
        list_prefix_from(self, &self.prefix, rel_prefix).await
    }
}

impl S3Store {
    /// Write one relative object. Caller owns compression/format decisions.
    pub async fn put_object(&self, rel: &str, bytes: &[u8]) -> Result<(), S3StoreError> {
        let key = self.key(rel)?;
        self.bucket.put_object(&key, bytes).await?;
        Ok(())
    }

    pub async fn put_json(&self, rel: &str, value: &serde_json::Value) -> Result<(), S3StoreError> {
        let bytes = serde_json::to_vec(value)?;
        self.put_object(rel, &bytes).await
    }

    pub async fn put_index(&self, space: S3Space, commit: &str, bytes: &[u8]) -> Result<(), S3StoreError> {
        let key = index_key(space, commit)?;
        self.put_object(&key, bytes).await
    }

    pub async fn put_asset_declaration(
        &self,
        space: S3Space,
        id: &str,
        decl_hash: &str,
        bytes: &[u8],
    ) -> Result<(), S3StoreError> {
        let key = declaration_key(space, id, decl_hash)?;
        self.put_object(&key, bytes).await
    }

    pub async fn put_lake_body(&self, note_id: &str, content_hash: &str, bytes: &[u8]) -> Result<(), S3StoreError> {
        let key = lake_body_key(note_id, content_hash)?;
        self.put_object(&key, bytes).await
    }

    pub async fn delete_object(&self, rel: &str) -> Result<(), S3StoreError> {
        let key = self.key(rel)?;
        self.bucket.delete_object(&key).await?;
        Ok(())
    }

    /// Delete every object under a relative prefix (sequential; caller owns concurrency policy).
    pub async fn delete_prefix(&self, rel_prefix: &str) -> Result<usize, S3StoreError> {
        let objects = self.list_prefix(rel_prefix).await?;
        let mut deleted = 0usize;
        for object in objects {
            let key = self.key(&object.key)?;
            self.bucket.delete_object(&key).await?;
            deleted += 1;
        }
        Ok(deleted)
    }
}

impl ObjectSource for S3Store {
    async fn get(&self, key: &str) -> Result<Option<Vec<u8>>, S3StoreError> {
        // rust-s3 的 get_object 不把 4xx 当错误：404 才是「对象不存在」，其余非 2xx 上抛。
        let response = self.bucket.get_object(key).await?;
        let status = response.status_code();
        if status == 404 {
            return Ok(None);
        }
        if !(200..300).contains(&status) {
            let body = String::from_utf8_lossy(response.as_slice()).to_string();
            return Err(S3StoreError::Http(status, body));
        }
        Ok(Some(response.to_vec()))
    }

    async fn list(&self, prefix: &str) -> Result<Vec<RawListEntry>, S3StoreError> {
        // rust-s3 默认 list_objects_v2（Bucket::new 里 listobjects_v2=true），未设 delimiter = 递归。
        let pages = self.bucket.list(prefix.to_string(), None).await?;
        let mut entries = Vec::new();
        for page in pages {
            for object in page.contents {
                entries.push(RawListEntry {
                    key: object.key,
                    size: object.size,
                    last_modified: if object.last_modified.is_empty() {
                        None
                    } else {
                        Some(object.last_modified)
                    },
                });
            }
        }
        Ok(entries)
    }
}

// ---------------------------------------------------------------------------
// 读取逻辑（对 ObjectSource 泛型，便于无网络单测）
// ---------------------------------------------------------------------------

fn normalize_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    }
}

fn strip_prefix<'a>(prefix: &str, key: &'a str) -> &'a str {
    key.strip_prefix(prefix).unwrap_or(key)
}

async fn read_pointer_from<S: ObjectSource + ?Sized>(
    source: &S,
    prefix: &str,
) -> Result<Option<S3Pointer>, S3StoreError> {
    let key = join_key(prefix, S3V3_POINTER_KEY)?;
    let Some(bytes) = source.get(&key).await? else {
        return Ok(None);
    };
    let bytes = decode_object_bytes(S3V3_POINTER_KEY, bytes)?;
    let pointer: S3Pointer = serde_json::from_slice(&bytes)?;
    validate_pointer(&pointer)?;
    Ok(Some(pointer))
}

async fn read_rel_object_from<S: ObjectSource + ?Sized>(
    source: &S,
    prefix: &str,
    rel: &str,
) -> Result<Option<S3RawObject>, S3StoreError> {
    let key = join_key(prefix, rel)?;
    let Some(bytes) = source.get(&key).await? else {
        return Ok(None);
    };
    let bytes = decode_object_bytes(rel, bytes)?;
    Ok(Some(S3RawObject { key: rel.to_string(), bytes }))
}

async fn read_index_from<S: ObjectSource + ?Sized>(
    source: &S,
    prefix: &str,
    space: S3Space,
    commit: &str,
) -> Result<Option<S3RawObject>, S3StoreError> {
    let rel = index_key(space, commit)?;
    read_rel_object_from(source, prefix, &rel).await
}

async fn read_declaration_from<S: ObjectSource + ?Sized>(
    source: &S,
    prefix: &str,
    space: S3Space,
    id: &str,
    decl_hash: &str,
) -> Result<Option<S3RawObject>, S3StoreError> {
    let rel = declaration_key(space, id, decl_hash)?;
    read_rel_object_from(source, prefix, &rel).await
}

async fn list_prefix_from<S: ObjectSource + ?Sized>(
    source: &S,
    prefix: &str,
    rel_prefix: &str,
) -> Result<Vec<S3ObjectInfo>, S3StoreError> {
    // 列出的 key 形如 "<归一化前缀>rel"（前缀带结尾 /）⇒ 去前缀必须用归一化形态，
    // 否则 "tenant" 去 "tenant/..." 会留下前导 '/'（曾单测抓到）。
    let normalized = normalize_prefix(prefix);
    let full = join_key(prefix, rel_prefix)?;
    let entries = source.list(&full).await?;
    Ok(entries
        .into_iter()
        .map(|entry| S3ObjectInfo {
            key: strip_prefix(&normalized, &entry.key).to_string(),
            size: entry.size,
            last_modified: entry.last_modified,
        })
        .collect())
}

// ---------------------------------------------------------------------------
// 测试（不触网：内存假 ObjectSource + 真实 gzip 固件）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::HashMap;
    use std::future::Future;
    use std::task::{Context, Poll, Waker};

    // ---- 真实 gzip 固件（python3 zlib 生成；首块类型分别 = fixed / dynamic / stored） ----

    const FIXED_TEXT: &str = r#"{"v":3,"space":"lake","notes":[],"folders":[]}"#;
    const FIXED_GZIP: &[u8] = &[
        0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x13, 0xab, 0x56, 0x2a, 0x53, 0xb2,
        0x32, 0xd6, 0x51, 0x2a, 0x2e, 0x48, 0x4c, 0x4e, 0x55, 0xb2, 0x52, 0xca, 0x49, 0xcc, 0x4e,
        0x55, 0xd2, 0x51, 0xca, 0xcb, 0x2f, 0x49, 0x2d, 0x56, 0xb2, 0x8a, 0x8e, 0xd5, 0x51, 0x4a,
        0xcb, 0xcf, 0x49, 0x49, 0x2d, 0x02, 0x73, 0x6a, 0x01, 0xc6, 0x85, 0x94, 0x2c, 0x2e, 0x00,
        0x00, 0x00,
    ];

    const DYNAMIC_TEXT: &str =
        "notes notes commit commit notes pointer notes index sync lakex baseline index index notes lakex quick\n";
    const DYNAMIC_GZIP: &[u8] = &[
        0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x13, 0x35, 0x8a, 0x4b, 0x0e, 0x80,
        0x30, 0x08, 0x44, 0xf7, 0x9e, 0x82, 0xab, 0x55, 0x64, 0x41, 0xda, 0x0e, 0x5a, 0x30, 0xd1,
        0xdb, 0x6b, 0xa4, 0x6e, 0xde, 0x7c, 0x61, 0x21, 0x4e, 0xf8, 0xc8, 0xd6, 0xbb, 0xc6, 0x2f,
        0xd9, 0xed, 0xa6, 0x08, 0x19, 0x33, 0x29, 0x36, 0xb9, 0xc8, 0x6f, 0x30, 0xb5, 0x52, 0x5f,
        0xbb, 0x16, 0x97, 0xa6, 0x90, 0xb9, 0x24, 0xf3, 0x9b, 0x87, 0xe3, 0x54, 0xae, 0xcb, 0x03,
        0x63, 0xa9, 0x6a, 0xd1, 0x66, 0x00, 0x00, 0x00,
    ];

    const STORED_TEXT: &str = "stored-block payload 0123456789 abcdefghijklmnopqrstuvwxyz\n";
    const STORED_GZIP: &[u8] = &[
        0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x13, 0x01, 0x3b, 0x00, 0xc4, 0xff,
        0x73, 0x74, 0x6f, 0x72, 0x65, 0x64, 0x2d, 0x62, 0x6c, 0x6f, 0x63, 0x6b, 0x20, 0x70, 0x61,
        0x79, 0x6c, 0x6f, 0x61, 0x64, 0x20, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38,
        0x39, 0x20, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x6b, 0x6c, 0x6d,
        0x6e, 0x6f, 0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x0a, 0x4f,
        0xf2, 0xaa, 0x5f, 0x3b, 0x00, 0x00, 0x00,
    ];

    const POINTER_TEXT: &str = r#"{"v":3,"epoch":"0b6f6a1e-1b2c-4d3e-8f90-a1b2c3d4e5f6","generation":7,"lake":{"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"quickNotes":{"commit":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},"createdAt":"2026-12-11T08:00:00.000Z","deviceId":"dev-1"}"#;
    const POINTER_GZIP: &[u8] = &[
        0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x13, 0xa5, 0x8f, 0xb1, 0x0e, 0xc2,
        0x30, 0x10, 0x43, 0xff, 0xe5, 0xe6, 0x04, 0x5d, 0x92, 0x12, 0x4a, 0x36, 0x46, 0x16, 0x26,
        0x26, 0xb6, 0xf4, 0x72, 0x85, 0xa8, 0xb4, 0x81, 0x12, 0xba, 0x54, 0xfd, 0x77, 0xd2, 0x91,
        0xb9, 0x96, 0x07, 0x5b, 0xb2, 0x9e, 0xe4, 0x19, 0x26, 0x70, 0x46, 0x00, 0xbf, 0x12, 0x3d,
        0xc0, 0x01, 0x36, 0xb6, 0xb5, 0x5e, 0xb1, 0x54, 0x8d, 0x26, 0x59, 0x05, 0xc3, 0xb2, 0x6e,
        0x8f, 0x28, 0xfd, 0xda, 0x4d, 0xa8, 0x78, 0xdf, 0x5a, 0x10, 0x70, 0xe7, 0x81, 0x47, 0x9f,
        0x63, 0x1a, 0xc0, 0x1d, 0x04, 0x3c, 0x7d, 0xc7, 0xe0, 0x66, 0xa0, 0xd4, 0xf7, 0x31, 0x17,
        0x4c, 0xb3, 0x51, 0xb0, 0x08, 0x78, 0x7f, 0x23, 0x75, 0x97, 0x94, 0xf9, 0xf3, 0x87, 0xa6,
        0x8d, 0x5a, 0xd1, 0x34, 0xb2, 0xcf, 0x1c, 0x4e, 0x2b, 0x4f, 0xa3, 0xb6, 0x52, 0x69, 0xa9,
        0xd4, 0x15, 0x6b, 0x87, 0x58, 0xbc, 0x43, 0xc4, 0x5b, 0x79, 0x19, 0x78, 0x8a, 0xc4, 0xe7,
        0x50, 0x56, 0x25, 0x4a, 0x05, 0xcb, 0x0f, 0xa4, 0x11, 0x69, 0xc0, 0x2f, 0x01, 0x00, 0x00,
    ];

    // ---- 无 async 运行时执行（假实现只在首次 poll 就 Ready） ----

    fn block_on<F: Future>(future: F) -> F::Output {
        let mut future = std::pin::pin!(future);
        let waker = Waker::noop();
        let mut context = Context::from_waker(waker);
        match future.as_mut().poll(&mut context) {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("测试 future 首次 poll 未完成（不应有真实等待）"),
        }
    }

    struct FakeSource {
        objects: HashMap<String, Vec<u8>>,
    }

    impl FakeSource {
        fn new() -> Self {
            Self { objects: HashMap::new() }
        }

        fn put(&mut self, key: &str, bytes: impl Into<Vec<u8>>) {
            self.objects.insert(key.to_string(), bytes.into());
        }
    }

    impl ObjectSource for FakeSource {
        async fn get(&self, key: &str) -> Result<Option<Vec<u8>>, S3StoreError> {
            Ok(self.objects.get(key).cloned())
        }

        async fn list(&self, prefix: &str) -> Result<Vec<RawListEntry>, S3StoreError> {
            let mut entries: Vec<RawListEntry> = self
                .objects
                .iter()
                .filter(|(key, _)| key.starts_with(prefix))
                .map(|(key, bytes)| RawListEntry {
                    key: key.clone(),
                    size: bytes.len() as u64,
                    last_modified: None,
                })
                .collect();
            entries.sort_by(|left, right| left.key.cmp(&right.key));
            Ok(entries)
        }
    }

    // ---- 前缀 / key ----

    #[test]
    fn normalizes_prefix() {
        assert_eq!(normalize_prefix(""), "");
        assert_eq!(normalize_prefix("/"), "");
        assert_eq!(normalize_prefix("lakex"), "lakex/");
        assert_eq!(normalize_prefix("/lakex/"), "lakex/");
        assert_eq!(normalize_prefix("a/b"), "a/b/");
        assert_eq!(normalize_prefix("//a//"), "a/");
    }

    #[test]
    fn joins_keys_with_prefix() {
        assert_eq!(join_key("", "meta/pointer.json").unwrap(), "meta/pointer.json");
        assert_eq!(join_key("lakex", "meta/pointer.json").unwrap(), "lakex/meta/pointer.json");
        assert_eq!(join_key("/lakex/", "meta/pointer.json").unwrap(), "lakex/meta/pointer.json");
        assert_eq!(join_key("a/b", "objects/x.lake").unwrap(), "a/b/objects/x.lake");
        assert_eq!(join_key("lakex", "").unwrap(), "lakex/");
        assert_eq!(join_key("", "").unwrap(), "");
    }

    #[test]
    fn rejects_unsafe_keys() {
        assert!(join_key("", "/meta/pointer.json").is_err());
        assert!(join_key("lakex", "meta//pointer.json").is_err());
        assert!(join_key("lakex", "meta/../pointer.json").is_err());
        assert!(join_key("lakex", "meta/./pointer.json").is_err());
        assert!(join_key("lakex", "meta/指针.json").is_err());
        assert!(join_key("lakex", "meta/pointer .json").is_err());
        assert!(join_key("bad prefix", "meta/pointer.json").is_err());
        assert!(join_key("lakex", &"a".repeat(MAX_KEY_LEN)).is_err());
    }

    #[test]
    fn builds_protocol_keys() {
        assert_eq!(index_key(S3Space::Lake, "abc").unwrap(), "meta/index/abc.json");
        assert_eq!(
            index_key(S3Space::QuickNotes, "abc").unwrap(),
            "quick-notes/meta/index/abc.json"
        );
        assert_eq!(
            declaration_key(S3Space::Lake, "note-1", "hash-1").unwrap(),
            "meta/assets/note-1/hash-1.json"
        );
        assert_eq!(
            declaration_key(S3Space::QuickNotes, "qn-1", "hash-1").unwrap(),
            "quick-notes/meta/assets/qn-1/hash-1.json"
        );
        assert_eq!(lake_body_key("note-1", "hash-1").unwrap(), "objects/note-1-hash-1.lake");
        assert_eq!(
            quick_note_body_key("hash-1").unwrap(),
            "quick-notes/objects/hash-1.qnote"
        );
        assert_eq!(lake_asset_key("note-1", "a.png").unwrap(), "assets/note-1/a.png");
        assert_eq!(
            quick_note_asset_key("qn-1", "a.png").unwrap(),
            "quick-notes/assets/qn-1/a.png"
        );
        // 路径段校验：分隔符 / 遍历直接拒绝。
        assert!(index_key(S3Space::Lake, "a/b").is_err());
        assert!(declaration_key(S3Space::Lake, "../n", "h").is_err());
        assert!(lake_body_key("n", "h/x").is_err());
        assert!(lake_asset_key("n", "..").is_err());
    }

    // ---- gzip 判据与解码 ----

    #[test]
    fn gzip_decision_is_key_based() {
        assert!(is_gzip_metadata_key("meta/pointer.json"));
        assert!(is_gzip_metadata_key("meta/index/abc.json"));
        assert!(is_gzip_metadata_key("meta/assets/n1/h1.json"));
        assert!(is_gzip_metadata_key("quick-notes/meta/index/abc.json"));
        assert!(is_gzip_metadata_key("quick-notes/meta/assets/qn1/h1.json"));
        assert!(!is_gzip_metadata_key("objects/n1-h1.lake"));
        assert!(!is_gzip_metadata_key("assets/n1/a.png"));
        assert!(!is_gzip_metadata_key("quick-notes/objects/h1.qnote"));
        assert!(!is_gzip_metadata_key("quick-notes/assets/qn1/a.png"));
    }

    #[test]
    fn decompresses_real_gzip_blocks() {
        for (fixture, expected) in [
            (FIXED_GZIP, FIXED_TEXT),
            (DYNAMIC_GZIP, DYNAMIC_TEXT),
            (STORED_GZIP, STORED_TEXT),
            (POINTER_GZIP, POINTER_TEXT),
        ] {
            let out = gzip::decompress(fixture, MAX_METADATA_BYTES).expect("fixture 必须能解压");
            assert_eq!(String::from_utf8(out).unwrap(), expected);
        }
    }

    #[test]
    fn skips_optional_gzip_header_fields() {
        // 复用 FIXED_GZIP 的 deflate 数据 + CRC/ISIZE，换成带 FEXTRA/FNAME/FCOMMENT/FHCRC 的头。
        let body = &FIXED_GZIP[10..];
        let mut custom = vec![0x1f, 0x8b, 0x08, 0x04 | 0x08 | 0x10 | 0x02, 0, 0, 0, 0, 0x02, 0x03];
        custom.extend_from_slice(&4u16.to_le_bytes());
        custom.extend_from_slice(b"abcd");
        custom.extend_from_slice(b"name.json\0");
        custom.extend_from_slice(b"comment\0");
        custom.extend_from_slice(&[0xaa, 0xbb]); // FHCRC（读取侧跳过，不校验）
        custom.extend_from_slice(body);
        assert_eq!(gzip::decompress(&custom, MAX_METADATA_BYTES).unwrap(), FIXED_TEXT.as_bytes());
    }

    #[test]
    fn rejects_broken_gzip() {
        // CRC 不符
        let mut broken_crc = FIXED_GZIP.to_vec();
        let last = broken_crc.len() - 8;
        broken_crc[last] ^= 0xff;
        assert!(matches!(
            gzip::decompress(&broken_crc, MAX_METADATA_BYTES),
            Err(S3StoreError::Gzip(_))
        ));
        // 截断
        assert!(matches!(
            gzip::decompress(&FIXED_GZIP[..FIXED_GZIP.len() - 4], MAX_METADATA_BYTES),
            Err(S3StoreError::Gzip(_))
        ));
        // 魔数不对
        assert!(matches!(
            gzip::decompress(&[0x00; 32], MAX_METADATA_BYTES),
            Err(S3StoreError::Gzip(_))
        ));
        // 输出上限（zip bomb 防护）
        assert!(matches!(
            gzip::decompress(FIXED_GZIP, 8),
            Err(S3StoreError::TooLarge { limit: 8, .. })
        ));
    }

    #[test]
    fn decode_object_bytes_only_touches_metadata_keys() {
        // 元数据 key + gzip 魔数 ⇒ 解压
        assert_eq!(
            decode_object_bytes("meta/index/a.json", FIXED_GZIP.to_vec()).unwrap(),
            FIXED_TEXT.as_bytes()
        );
        // 元数据 key 但没有魔数（历史/手写对象）⇒ 原样返回（与 TS decodeRemoteObject 一致）
        let plain = br#"{"v":3,"space":"lake","notes":[],"folders":[]}"#.to_vec();
        assert_eq!(
            decode_object_bytes("meta/index/b.json", plain.clone()).unwrap(),
            plain
        );
        // 非元数据 key 即使以 1f 8b 开头也原样返回（P0 附件事故的护栏）
        let body = vec![0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02];
        assert_eq!(
            decode_object_bytes("assets/n1/a.png", body.clone()).unwrap(),
            body
        );
    }

    // ---- 读取路径（假 source，不触网） ----

    #[test]
    fn reads_pointer_with_prefix_and_gzip() {
        let mut source = FakeSource::new();
        source.put("tenant/meta/pointer.json", POINTER_GZIP);
        let pointer = block_on(read_pointer_from(&source, "tenant"))
            .unwrap()
            .expect("pointer 存在");
        assert_eq!(pointer.v, 3);
        assert_eq!(pointer.epoch, "0b6f6a1e-1b2c-4d3e-8f90-a1b2c3d4e5f6");
        assert_eq!(pointer.generation, 7);
        assert_eq!(pointer.lake.commit, "b".repeat(64));
        assert_eq!(pointer.quick_notes.commit, "c".repeat(64));
        assert_eq!(pointer.created_at, "2026-12-11T08:00:00.000Z");
        assert_eq!(pointer.device_id.as_deref(), Some("dev-1"));
    }

    #[test]
    fn missing_pointer_is_none() {
        let source = FakeSource::new();
        assert!(block_on(read_pointer_from(&source, "")).unwrap().is_none());
        assert!(block_on(read_pointer_from(&source, "tenant")).unwrap().is_none());
    }

    #[test]
    fn rejects_invalid_pointer_payloads() {
        let mut bad_version = FakeSource::new();
        bad_version.put(
            "meta/pointer.json",
            r#"{"v":2,"epoch":"0b6f6a1e-1b2c-4d3e-8f90-a1b2c3d4e5f6","generation":1,"lake":{"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"quickNotes":{"commit":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},"createdAt":"2026-12-11T08:00:00.000Z"}"#,
        );
        assert!(matches!(
            block_on(read_pointer_from(&bad_version, "")),
            Err(S3StoreError::InvalidPointer(_))
        ));

        let mut bad_epoch = FakeSource::new();
        bad_epoch.put(
            "meta/pointer.json",
            r#"{"v":3,"epoch":"not-a-uuid","generation":1,"lake":{"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"quickNotes":{"commit":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},"createdAt":"2026-12-11T08:00:00.000Z"}"#,
        );
        assert!(matches!(
            block_on(read_pointer_from(&bad_epoch, "")),
            Err(S3StoreError::InvalidPointer(_))
        ));

        let mut bad_commit = FakeSource::new();
        bad_commit.put(
            "meta/pointer.json",
            r#"{"v":3,"epoch":"0b6f6a1e-1b2c-4d3e-8f90-a1b2c3d4e5f6","generation":1,"lake":{"commit":"xyz"},"quickNotes":{"commit":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},"createdAt":"2026-12-11T08:00:00.000Z"}"#,
        );
        assert!(matches!(
            block_on(read_pointer_from(&bad_commit, "")),
            Err(S3StoreError::InvalidPointer(_))
        ));

        let mut bad_json = FakeSource::new();
        bad_json.put("meta/pointer.json", b"not json".to_vec());
        assert!(matches!(
            block_on(read_pointer_from(&bad_json, "")),
            Err(S3StoreError::Json(_))
        ));
    }

    #[test]
    fn index_and_declaration_bytes_are_opaque() {
        let commit = "d".repeat(64);
        let mut source = FakeSource::new();
        source.put(&format!("tenant/meta/index/{commit}.json"), FIXED_GZIP);
        source.put(
            &format!("tenant/quick-notes/meta/index/{commit}.json"),
            DYNAMIC_GZIP,
        );
        source.put("tenant/meta/assets/note-1/hash-1.json", STORED_GZIP);

        let lake = block_on(read_index_from(&source, "tenant", S3Space::Lake, &commit))
            .unwrap()
            .expect("lake 索引存在");
        // 原字节逐字节一致 ⇒ 读取侧没有解析/重序列化（重序列化会改 commit hash）。
        assert_eq!(lake.key, format!("meta/index/{commit}.json"));
        assert_eq!(lake.bytes, FIXED_TEXT.as_bytes());

        let quick = block_on(read_index_from(&source, "tenant", S3Space::QuickNotes, &commit))
            .unwrap()
            .expect("小记索引存在");
        assert_eq!(quick.key, format!("quick-notes/meta/index/{commit}.json"));
        assert_eq!(quick.bytes, DYNAMIC_TEXT.as_bytes());

        let declaration =
            block_on(read_declaration_from(&source, "tenant", S3Space::Lake, "note-1", "hash-1"))
                .unwrap()
                .expect("声明存在");
        assert_eq!(declaration.key, "meta/assets/note-1/hash-1.json");
        assert_eq!(declaration.bytes, STORED_TEXT.as_bytes());

        // 不存在 ⇒ None，而不是错误
        let missing_commit = "e".repeat(64);
        assert!(
            block_on(read_index_from(&source, "tenant", S3Space::Lake, &missing_commit))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn reads_bodies_without_decompressing() {
        let magic_body = vec![0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef];
        let mut source = FakeSource::new();
        source.put("tenant/objects/note-1-hash-1.lake", magic_body.clone());
        let object =
            block_on(read_rel_object_from(&source, "tenant", "objects/note-1-hash-1.lake"))
                .unwrap()
                .expect("正文存在");
        assert_eq!(object.bytes, magic_body);
        assert_eq!(object.key, "objects/note-1-hash-1.lake");
    }

    #[test]
    fn lists_prefix_with_relative_keys_and_sizes() {
        let mut source = FakeSource::new();
        source.put("tenant/meta/index/a.json", vec![0u8; 20]);
        source.put("tenant/objects/n1-x.lake", vec![0u8; 5]);
        source.put("other/pointer.json", vec![0u8; 3]);

        let all = block_on(list_prefix_from(&source, "tenant", "")).unwrap();
        assert_eq!(all.len(), 2);
        let keys: Vec<&str> = all.iter().map(|entry| entry.key.as_str()).collect();
        assert_eq!(keys, vec!["meta/index/a.json", "objects/n1-x.lake"]);
        assert_eq!(all[0].size, 20);
        assert_eq!(all[1].size, 5);

        let objects = block_on(list_prefix_from(&source, "tenant", "objects/")).unwrap();
        assert_eq!(objects.len(), 1);
        assert_eq!(objects[0].key, "objects/n1-x.lake");
        assert_eq!(objects[0].last_modified, None);

        // 前缀之外的对象不会被误当成相对 key 返回。
        let root = block_on(list_prefix_from(&source, "", "other/")).unwrap();
        assert_eq!(root.len(), 1);
        assert_eq!(root[0].key, "other/pointer.json");
    }

    // ---- 配置 ----

    #[test]
    fn rejects_incomplete_config() {
        let valid = S3Config {
            endpoint: "https://s3.example.com".into(),
            region: "cn-north-1".into(),
            bucket: "lakex-notes".into(),
            prefix: "tenant".into(),
            access_key: "ak".into(),
            secret_key: "sk".into(),
            path_style: true,
        };
        // 只测「本地校验失败」路径：不构造 Bucket、不触网。
        for config in [
            S3Config { endpoint: "".into(), ..valid.clone() },
            S3Config { bucket: "".into(), ..valid.clone() },
            S3Config { region: "  ".into(), ..valid.clone() },
            S3Config { access_key: "".into(), ..valid.clone() },
            S3Config { secret_key: "".into(), ..valid.clone() },
            S3Config { prefix: "bad prefix".into(), ..valid.clone() },
        ] {
            assert!(matches!(
                S3Store::open(config),
                Err(S3StoreError::InvalidConfig(_)) | Err(S3StoreError::InvalidKey(_))
            ));
        }
    }

    #[test]
    fn normalizes_endpoint() {
        assert_eq!(normalize_endpoint("https://s3.example.com/"), "https://s3.example.com");
        assert_eq!(normalize_endpoint("  s3.example.com  "), "https://s3.example.com");
        assert_eq!(normalize_endpoint("http://127.0.0.1:9000"), "http://127.0.0.1:9000");
        assert_eq!(normalize_endpoint(""), "");
    }
}
impl S3Store {
    /// Best-effort v3 lock: fresh lock wins, otherwise write own and read back after settle.
    pub async fn acquire_lock(&self, device_id: &str, ttl_ms: u64) -> Result<bool, S3StoreError> {
        if let Some(bytes) = self.read_object("meta/lock.json").await? {
            if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes.bytes) {
                let time = value.get("time").and_then(serde_json::Value::as_u64).unwrap_or(0);
                let ttl = value.get("ttl").and_then(serde_json::Value::as_u64).unwrap_or(ttl_ms);
                let now = now_ms();
                if now.saturating_sub(time) < ttl {
                    return Ok(false);
                }
            }
        }
        self.put_json(
            "meta/lock.json",
            &serde_json::json!({ "deviceId": device_id, "time": now_ms(), "ttl": ttl_ms }),
        )
        .await?;
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let Some(bytes) = self.read_object("meta/lock.json").await? else { return Ok(false); };
        let value: serde_json::Value = serde_json::from_slice(&bytes.bytes)?;
        Ok(value.get("deviceId").and_then(serde_json::Value::as_str) == Some(device_id))
    }

    pub async fn release_lock(&self, device_id: &str) -> Result<(), S3StoreError> {
        let Some(bytes) = self.read_object("meta/lock.json").await? else { return Ok(()); };
        let value: serde_json::Value = serde_json::from_slice(&bytes.bytes)?;
        if value.get("deviceId").and_then(serde_json::Value::as_str) == Some(device_id) {
            self.delete_object("meta/lock.json").await?;
        }
        Ok(())
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}
