//! 桌面工作区写平面（第一版）—— 树/笔记元数据 + 回收站生命周期的 Rust 落点。
//!
//! # 为什么是「自由函数 + 扩展 trait」而不是 impl Store
//!
//! store.rs 的 Store 字段（root / conn）是私有的，且本次迁移不改 store.rs。
//! 所以本文件提供两层 API：
//!
//! 1. 自由函数：create_note(&mut Connection, &Path, ..) 等。&mut Connection 是
//!    rusqlite::Connection::transaction 的硬要求（事务必须拿可变借用）；&Path 只给
//!    需要落正文/清文件的函数用。纯 Rust、无 Tauri、无 UI。
//! 2. StoreWritePlane 扩展 trait：store.write_plane()?.create_note(..)。它只用
//!    Store 的公开方法 lock() / workspace_root()（不碰私有字段），内部持 MutexGuard
//!    与工作区根，因此一次写调用只锁一次库。
//!
//! # 语义来源（与 TS 逐条对齐，改动前先读这些文件）
//!
//! - 建/改名/图标/移动：electron/store.ts 的 createNoteInWithContent、
//!   electron/noteMetadataRepository.ts、electron/treeSort.ts；
//! - 回收站：electron/trashLifecycle.ts（软删级联 / 恢复 / 彻底删除）；
//! - schema 列：electron/schemaInit.ts（不新增列，全部用现有列）。
//!
//! # 本切片不做的事（后续切片补，不要在别处偷偷实现）
//!
//! - 不写 FTS（notes-search）：TS 的 upsertSearch/removeSearch 在 Rust 尚无对应实现；
//!   本文件只回传受影响的 note_ids，由调用方（或后续索引切片）回填/移除。
//! - 不做日记「年/月分组补建」：恢复日记条目且原分组已不在时本版明确报错，不静默把日记
//!   丢回知识库（AGENTS §3#25；TS 的 ensureDiaryGroupsForRestore 未迁）。
//! - 不做 S 同步镜像写（applyRemoteNodeIcon / importRemoteFolder 一类）与 I 导入路径；
//!   那些是独立写路径，不经本文件的用户守卫。
//! - 不写同步账本（deleted_notes 之外的 tombstones_published_at 等由同步侧维护）。
//!
//! # 调用方分类（AGENTS §3#23）
//!
//! create_note / rename_tree_node / set_node_icon / move_tree_node = U 用户写；
//! soft_delete_tree_node / restore_trash_node / purge_trash_node = U 用户入口
//! （软删要求幂等；恢复是唯一显式例外，写 restore_pending_at）。守卫只在本文件，
//! 不要把它们下沉到后续共用的底层写函数（同步 apply 必须能绕过回收站守卫）。
//!
//! # 集成（需要 lead 另外做的一次性动作）
//!
//! 1. crates/lakex-core/src/lib.rs 增加 mod write_plane; 与 pub use write_plane::*;
//! 2. src-tauri/src/lib.rs 的写命令：
//!      use lakex_core::StoreWritePlane;
//!      let mut plane = state.store.write_plane()?;
//!      let node = plane.create_note(&CreateNote { .. })?;
//! 3. 错误：本文件用 WriteError（语义比 StoreError 细：InvalidInput）。StoreError 可 From
//!    成 WriteError（锁中毒等），反向不提供；命令层直接把 WriteError 转成 Tauri 错误串即可。
//! 4. 正文/文件路径全部走 crate::paths（与 TS 的 noteBodyRelativePath 同构），不另造。
//! 5. 编译/测试前需要 lib.rs 的 mod 声明；未加声明时本文件不参与构建（见交付说明）。

use std::{
    fs,
    path::{Path, PathBuf},
    sync::MutexGuard,
};

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};

use crate::{
    contracts::TreeNode,
    paths::{assets_dir, note_body_path, TRASH_NOTEBOOK_ID, WORKSPACE_ID},
    store::{Store, StoreError},
};

/// 兜底「未分类」笔记本（AGENTS §3#12：固定 id + 惰性创建，认 id 不认名字）。
pub const FALLBACK_NOTEBOOK_ID: &str = "notebook-uncategorized";
/// 兜底「未分类」笔记本标题。
pub const FALLBACK_NOTEBOOK_TITLE: &str = "未分类";
/// 日记本 tree_nodes.space 的唯一合法值（docs/DIARY.md）。
pub const DIARY_FOLDER_SPACE: &str = "diary";

/// 本切片支持的文档类型（与 src/core/noteKind.ts 的 NOTE_KINDS 一致）。
pub const NOTE_KINDS: [&str; 5] = ["doc", "usheet", "bitable", "board", "ink"];

/// 单条 SQL 的 IN (...) 分块大小（远低于 SQLite 默认 999 参数上限）。
const ID_CHUNK: usize = 400;

/// 默认表格网格（与 src/core/usheetDoc.ts 的 USHEET_DEFAULT_ROWS/COLUMNS 一致）。
const USHEET_DEFAULT_ROWS: i64 = 35;
const USHEET_DEFAULT_COLUMNS: i64 = 16;

pub type WriteResult<T> = std::result::Result<T, WriteError>;

/// 写平面错误。比 StoreError 多一个 InvalidInput（守卫/校验失败），
/// 其余变体与 Store 一一对应，便于调用方统一处理。
#[derive(Debug, thiserror::Error)]
pub enum WriteError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("node not found: {0}")]
    NotFound(String),
    #[error("invalid id: {0}")]
    InvalidId(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("transaction: {0}")]
    Transaction(String),
}

impl From<StoreError> for WriteError {
    fn from(value: StoreError) -> Self {
        match value {
            StoreError::Sqlite(error) => WriteError::Sqlite(error),
            StoreError::Io(error) => WriteError::Io(error),
            StoreError::NotFound(message) => WriteError::NotFound(message),
            StoreError::InvalidId(id) => WriteError::InvalidId(id),
            StoreError::Transaction(message) => WriteError::Transaction(message),
        }
    }
}

/// 新建文档入参（kind 必填；parent_id = None 时落到兜底笔记本，与 TS createNote 一致）。
#[derive(Debug, Clone)]
pub struct CreateNote<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub parent_id: Option<&'a str>,
    /// doc | usheet | bitable | board | ink（未知值报错，不做静默降级）。
    pub kind: &'a str,
    /// 显式最终排序值：同级 sort_order >= 该值 的节点整体 +1 后再插入（与 TS afterSortOrder+1 同向）。
    /// 缺省 = 同级末尾（MAX+1）。
    pub sort_order: Option<i64>,
}

/// 新建目录节点入参（notebook/group；不创建 note）。
#[derive(Debug, Clone)]
pub struct CreateFolder<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub parent_id: Option<&'a str>,
    pub node_type: &'a str,
    pub space: Option<&'a str>,
    pub sort_order: Option<i64>,
}


/// 清空回收站：逐个 purge 回收站根节点。失败计入 skipped，不中断其余节点。
pub fn empty_trash(conn: &mut Connection, root: &Path) -> WriteResult<crate::contracts::EmptyTrashOutcome> {
    let ids: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT id FROM tree_nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY sort_order",
        )?;
        let rows = stmt.query_map([TRASH_NOTEBOOK_ID], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut purged = 0usize;
    let mut skipped = 0usize;
    for id in ids {
        match purge_trash_node(conn, root, &id) {
            Ok(_) => purged += 1,
            Err(_) => skipped += 1,
        }
    }
    Ok(crate::contracts::EmptyTrashOutcome { purged, skipped })
}

/// 新建目录节点（notebook/group）：只写 tree_nodes，不创建 note。
/// notebook 必须根层；group 必须有父；space 只接受 None/diary（且仅 notebook）。
pub fn create_folder(conn: &mut Connection, input: &CreateFolder<'_>) -> WriteResult<TreeNode> {
    let id = input.id.trim();
    if !is_safe_path_segment(id) {
        return Err(WriteError::InvalidId(format!("无效的节点 ID: {id}")));
    }
    if input.node_type != "notebook" && input.node_type != "group" {
        return Err(WriteError::InvalidInput(format!("不支持的目录类型: {}", input.node_type)));
    }
    let title = input.title.trim();
    if title.is_empty() {
        return Err(WriteError::InvalidInput("名称不能为空".to_string()));
    }
    if input.node_type == "notebook" && input.parent_id.is_some() {
        return Err(WriteError::InvalidInput("笔记本只能位于根层".to_string()));
    }
    if input.node_type == "group" && input.parent_id.is_none() {
        return Err(WriteError::InvalidInput("分组必须位于目录节点下".to_string()));
    }
    if let Some(space) = input.space {
        if space != DIARY_FOLDER_SPACE || input.node_type != "notebook" {
            return Err(WriteError::InvalidInput("space 只允许 notebook 的 diary".to_string()));
        }
    }
    let tx = conn.transaction()?;
    if let Some(parent) = input.parent_id {
        let parent_type: Option<String> = tx
            .query_row(
                "SELECT node_type FROM tree_nodes WHERE id=? AND deleted_at IS NULL AND trashed_at IS NULL",
                [parent],
                |row| row.get(0),
            )
            .optional()?;
        if parent_type.is_none() {
            return Err(WriteError::InvalidInput("父节点不存在或不可用".to_string()));
        }
    }
    let now = now_iso();
    let sort_order = if let Some(order) = input.sort_order {
        shift_siblings_from(&tx, input.parent_id, order, &now)?;
        order
    } else {
        next_sort_order(&tx, input.parent_id)?
    };
    tx.execute(
        "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_dirty,is_conflict,space) \
         VALUES(?1,?2,?3,?4,?5,NULL,?6,?7,?7,1,0,?8)",
        params![id, WORKSPACE_ID, input.parent_id, input.node_type, title, sort_order, &now, input.space],
    )?;
    let node = read_tree_node(&tx, id)?;
    tx.commit()?;
    Ok(node)
}

/// 软删结果。note_ids 供调用方回填/移除搜索索引（本切片不写 FTS）。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashMoveOutcome {
    pub root_id: String,
    pub trashed_at: String,
    /// 幂等命中（已在回收站/已在回收站子树）：没有写任何行。
    pub already_trashed: bool,
    /// 本次涉及的笔记 id（根 + 子树；已幂等时为空）。
    pub note_ids: Vec<String>,
}

/// 恢复结果。fell_back 必须如实告知 UI：原父不可用时落到兜底笔记本（261124「恢复后消失」事故）。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreOutcome {
    pub node_id: String,
    pub parent_id: Option<String>,
    pub parent_title: String,
    pub fell_back: bool,
}

/// 彻底删除结果。文件清理在事务提交后做（失败只记录，不回滚 DB —— 与 TS 同口径）。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeOutcome {
    pub root_id: String,
    pub removed_nodes: usize,
    pub removed_notes: Vec<String>,
    pub tombstones: usize,
    pub removed_files: Vec<String>,
    pub failed_files: Vec<String>,
}

// ---------------------------------------------------------------------------
// 公开写 API
// ---------------------------------------------------------------------------

/// 新建文档：notes 行 + tree_nodes 行同事务，正文先原子落盘（失败回收半成品）。
///
/// 语义对齐 Store.createNoteInWithContent：
/// - 标题 trim 后为空 -> 无标题文档；
/// - parent_id = None -> 兜底笔记本（resolve_fallback_notebook，固定 id 惰性创建）；
/// - sort_order = None -> 同级 MAX+1；= Some(n) -> 同级 >= n 整体 +1 后插 n（两表同事务）；
/// - 文档 id = 节点 id = note_file_id（与 schemaInit 种子/TS 一致）。
pub fn create_note(
    conn: &mut Connection,
    root: &Path,
    input: &CreateNote<'_>,
) -> WriteResult<TreeNode> {
    let id = input.id.trim();
    if !is_safe_path_segment(id) {
        return Err(WriteError::InvalidId(format!("无效的笔记 ID: {id}")));
    }
    let kind = validate_note_kind(input.kind)?;
    let title = {
        let trimmed = input.title.trim();
        if trimmed.is_empty() {
            "无标题文档".to_string()
        } else {
            trimmed.to_string()
        }
    };

    // 父节点：空/缺省 -> 兜底笔记本（TS parentId ?? resolveParentNotebook）。
    let parent = match input.parent_id.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => value.to_string(),
        None => resolve_fallback_notebook(conn)?,
    };
    if parent == id {
        return Err(WriteError::InvalidInput(format!("不能把笔记建在自己下面: {id}")));
    }
    assert_parent_compatible(conn, Some(&parent), "note")?;
    assert_diary_create_target(conn, &parent, "新建文档")?;

    if row_exists(conn, "notes", id)? || row_exists(conn, "tree_nodes", id)? {
        return Err(WriteError::InvalidInput(format!("笔记已存在: {id}")));
    }
    // 「已彻底删除」是永久语义（AGENTS §3#15）：id 有墓碑就不能复用，否则会复活已删条目。
    if row_exists(conn, "deleted_notes", id)? {
        return Err(WriteError::InvalidInput(format!("该 id 已被彻底删除，不能复用: {id}")));
    }

    let sort_order = match input.sort_order {
        Some(order) if order < 0 => {
            return Err(WriteError::InvalidInput(format!("排序值不能为负: {order}")));
        }
        Some(order) => order,
        None => next_sort_order(conn, Some(&parent))?,
    };

    // 正文先落盘（TS 同序）：DB 失败时回收；DB 成功时绝不误删。
    let body_path = note_body_path(root, kind, id);
    let body = default_note_body(kind, id)?;
    write_body_atomic(&body_path, &body)?;

    let result = (|| -> WriteResult<TreeNode> {
        let tx = conn.transaction()?;
        let now = now_iso();
        if let Some(order) = input.sort_order {
            shift_siblings_from(&tx, Some(&parent), order, &now)?;
        }
        tx.execute(
            "INSERT INTO notes(id,title,parent_id,sort_order,updated_at,is_dirty,kind) VALUES(?1,?2,?3,?4,?5,1,?6)",
            params![id, &title, &parent, sort_order, &now, kind],
        )?;
        tx.execute(
            "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_dirty,is_conflict) \
             VALUES(?1,?2,?3,'note',?4,?1,?5,?6,?6,1,0)",
            params![id, WORKSPACE_ID, &parent, &title, sort_order, &now],
        )?;
        let _ = crate::store::upsert_search_row(&tx, id, &title, &body);
        let node = read_tree_node(&tx, id)?;
        tx.commit()?;
        Ok(node)
    })();

    if result.is_err() && !row_exists(conn, "notes", id).unwrap_or(true) {
        let _ = fs::remove_file(&body_path);
    }
    result
}

/// 改名：tree_nodes + notes（经 note_file_id）同事务，标 is_dirty=1。
/// 守卫：回收站/已删/purged 拒写；日记子树（年/月分组、日记条目）拒写，日记本本身允许（261113）。
pub fn rename_tree_node(conn: &mut Connection, id: &str, title: &str) -> WriteResult<TreeNode> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Err(WriteError::InvalidInput("名称不能为空".to_string()));
    }
    ensure_writable_node(conn, id)?;
    assert_not_diary_content(conn, id, "改名")?;

    let tx = conn.transaction()?;
    let now = now_iso();
    let changed = tx.execute(
        "UPDATE tree_nodes SET title=?1,updated_at=?2,is_dirty=1 WHERE id=?3 AND deleted_at IS NULL",
        params![trimmed, &now, id],
    )?;
    if changed == 0 {
        return Err(WriteError::NotFound(format!("节点不存在: {id}")));
    }
    tx.execute(
        "UPDATE notes SET title=?1,updated_at=?2,is_dirty=1 WHERE id=(SELECT note_file_id FROM tree_nodes WHERE id=?3) AND deleted_at IS NULL",
        params![trimmed, &now, id],
    )?;
    let _ = crate::store::refresh_search_title(&tx, id, trimmed);
    let node = read_tree_node(&tx, id)?;
    tx.commit()?;
    Ok(node)
}


/// 设置编辑锁（≠ 加密）：只写 notes.is_locked/locked_at 与 tree_nodes 脏位。
pub fn set_note_locked(conn: &mut Connection, id: &str, locked: bool) -> WriteResult<()> {
    ensure_writable_node(conn, id)?;
    let now = now_iso();
    let tx = conn.transaction()?;
    let changed = tx.execute(
        "UPDATE notes SET is_locked=?2,locked_at=?3,updated_at=?4,is_dirty=1 WHERE id=?1 AND deleted_at IS NULL",
        params![id, if locked { 1 } else { 0 }, if locked { Some(now.clone()) } else { None }, &now],
    )?;
    if changed == 0 {
        return Err(WriteError::NotFound(format!("文档不存在: {id}")));
    }
    tx.execute("UPDATE tree_nodes SET updated_at=?2,is_dirty=1 WHERE id=?1", params![id, &now])?;
    tx.commit()?;
    Ok(())
}

/// 设置/清除节点图标：只写 tree_nodes.icon（+ 时间戳/脏位；notes 行同步时间戳）。
/// 长度校验与 TS 一致：null 或 UTF-16 长度 <= 16（emoji 常占 2 个 code unit）。
pub fn set_node_icon(
    conn: &mut Connection,
    id: &str,
    icon: Option<&str>,
) -> WriteResult<TreeNode> {
    if let Some(value) = icon {
        if value.encode_utf16().count() > 16 {
            return Err(WriteError::InvalidInput("无效的图标".to_string()));
        }
    }
    ensure_writable_node(conn, id)?;
    assert_not_diary_content(conn, id, "换图标")?;

    let tx = conn.transaction()?;
    let now = now_iso();
    let changed = tx.execute(
        "UPDATE tree_nodes SET icon=?1,updated_at=?2,is_dirty=1 WHERE id=?3 AND deleted_at IS NULL",
        params![icon, &now, id],
    )?;
    if changed == 0 {
        return Err(WriteError::NotFound(format!("节点不存在: {id}")));
    }
    tx.execute(
        "UPDATE notes SET updated_at=?1,is_dirty=1 WHERE id=(SELECT note_file_id FROM tree_nodes WHERE id=?2) AND deleted_at IS NULL",
        params![&now, id],
    )?;
    let node = read_tree_node(&tx, id)?;
    tx.commit()?;
    Ok(node)
}

/// 移动节点：校验父节点兼容（回收站不可作父 / 笔记本只能根层 / note·group 必须有父），
/// 同事务更新两表父关系与时间戳，并把目标父的全部同级重写成 0..n 连续排序
/// （任务要求 reorder siblings in transaction；语义 = TS moveTreeNodeOrdered）。
///
/// sort_order = None -> 目标同级末尾；Some(n) -> 插到第 n 位（越界夹取）。
pub fn move_tree_node(
    conn: &mut Connection,
    id: &str,
    new_parent_id: Option<&str>,
    sort_order: Option<i64>,
) -> WriteResult<TreeNode> {
    let node = ensure_writable_node(conn, id)?;
    let target = new_parent_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    assert_diary_move(conn, &node, target.as_deref())?;
    if let Some(target_id) = target.as_deref() {
        if target_id == id {
            return Err(WriteError::InvalidInput("不能移动到自身".to_string()));
        }
        let subtree = subtree_ids_parent_edges(conn, id)?;
        if subtree.iter().any(|candidate| candidate == target_id) {
            return Err(WriteError::InvalidInput("不能移动到子节点".to_string()));
        }
    }
    assert_parent_compatible(conn, target.as_deref(), &node.node_type)?;

    let tx = conn.transaction()?;
    let now = now_iso();
    tx.execute(
        "UPDATE tree_nodes SET parent_id=?1,updated_at=?2,is_dirty=1 WHERE id=?3 AND deleted_at IS NULL",
        params![target.as_deref(), &now, id],
    )?;
    if let Some(note_id) = node.note_file_id.as_deref() {
        tx.execute(
            "UPDATE notes SET parent_id=?1,updated_at=?2,is_dirty=1 WHERE id=?3 AND deleted_at IS NULL",
            params![target.as_deref(), &now, note_id],
        )?;
    }
    reorder_siblings(&tx, target.as_deref(), id, sort_order, &now)?;
    let moved = read_tree_node(&tx, id)?;
    tx.commit()?;
    Ok(moved)
}


/// Reorder active siblings under one parent. Only the order is written; parents are not changed.
pub fn reorder_tree_nodes(conn: &mut Connection, parent_id: Option<&str>, ordered_ids: &[String]) -> WriteResult<()> {
    let parent = parent_id.map(str::trim).filter(|value| !value.is_empty());
    if let Some(parent) = parent {
        let node = ensure_writable_node(conn, parent)?;
        if node.node_type == "note" {
            return Err(WriteError::InvalidInput("父节点不能是文档".to_string()));
        }
    }
    for id in ordered_ids {
        let node = ensure_writable_node(conn, id)?;
        if node.parent_id.as_deref() != parent {
            return Err(WriteError::InvalidInput(format!("节点不在目标父级下: {id}")));
        }
        if node.space.as_deref() == Some("diary") {
            return Err(WriteError::InvalidInput("日记顺序不可调整".to_string()));
        }
    }
    let tx = conn.transaction()?;
    let now = now_iso();
    for (index, id) in ordered_ids.iter().enumerate() {
        tx.execute("UPDATE tree_nodes SET sort_order=?1,updated_at=?2,is_dirty=1 WHERE id=?3 AND deleted_at IS NULL", params![index as i64, &now, id])?;
        tx.execute("UPDATE notes SET sort_order=?1 WHERE id=?2", params![index as i64, id])?;
    }
    tx.commit()?;
    Ok(())
}

/// 软删（移入回收站笔记本）：不写墓碑、不删正文/资产，只标 trashed_at +
/// deleted_from_parent_id（恢复路径）+ is_dirty=1，并级联整棵子树。
///
/// 桌面语义（trashLifecycle.deleteTreeNode，AGENTS §3#5）：
/// - 根：parent_id -> 回收站；deleted_from_parent_id = 原父；清 restore_pending_at；
/// - 子树（parent 边 ∪ 被同步扁平化的 deleted_from_parent_id + trashed_at 边）：
///   父不变，只标 trashed_at，deleted_from_parent_id = COALESCE(原值, parent_id)，
///   已 trashed 的后代不动（保住删除时刻与 90 天钟，261124 B6）；
/// - 幂等：已在回收站 / 已在回收站子树 -> 直接返回 already_trashed=true，不改 parent
///   （批量删除顺序不能拆子树）。
pub fn soft_delete_tree_node(conn: &mut Connection, id: &str) -> WriteResult<TrashMoveOutcome> {
    if id == TRASH_NOTEBOOK_ID {
        return Err(WriteError::InvalidInput("不能删除回收站笔记本".to_string()));
    }
    let node = fetch_node(conn, id)?;
    if node.deleted_at.is_some() {
        return Err(WriteError::NotFound(format!("节点不存在: {id}")));
    }
    assert_not_diary_notebook(&node, "删除")?;

    if node.parent_id.as_deref() == Some(TRASH_NOTEBOOK_ID) || node.trashed_at.is_some() {
        return Ok(TrashMoveOutcome {
            root_id: id.to_string(),
            trashed_at: node.trashed_at.unwrap_or_else(now_iso),
            already_trashed: true,
            note_ids: Vec::new(),
        });
    }

    let now = now_iso();
    let tx = conn.transaction()?;
    let subtree = flattened_subtree_ids(&tx, id)?;
    let subtree_without_root: Vec<String> =
        subtree.into_iter().filter(|candidate| candidate != id).collect();

    if let Some(note_id) = node.note_file_id.as_deref() {
        tx.execute(
            "UPDATE notes SET parent_id=?1,trashed_at=?2,deleted_from_parent_id=?3,updated_at=?2,is_dirty=1,restore_pending_at=NULL \
             WHERE id=?4 AND deleted_at IS NULL AND trashed_at IS NULL",
            params![TRASH_NOTEBOOK_ID, &now, node.parent_id.as_deref(), note_id],
        )?;
    }
    let changed = tx.execute(
        "UPDATE tree_nodes SET parent_id=?1,trashed_at=?2,deleted_from_parent_id=?3,updated_at=?2,is_dirty=1 \
         WHERE id=?4 AND deleted_at IS NULL AND trashed_at IS NULL",
        params![TRASH_NOTEBOOK_ID, &now, node.parent_id.as_deref(), id],
    )?;
    if changed == 0 {
        // 并发下已被别人移入回收站：按幂等处理（不重复改 parent，事务回滚）。
        return Ok(TrashMoveOutcome {
            root_id: id.to_string(),
            trashed_at: node.trashed_at.unwrap_or(now),
            already_trashed: true,
            note_ids: Vec::new(),
        });
    }

    let mut note_ids = Vec::new();
    if let Some(note_id) = node.note_file_id.clone() {
        note_ids.push(note_id);
    }
    if !subtree_without_root.is_empty() {
        exec_ids(
            &tx,
            "UPDATE tree_nodes SET trashed_at=?1,updated_at=?1,is_dirty=1, \
             deleted_from_parent_id=COALESCE(deleted_from_parent_id,parent_id) \
             WHERE deleted_at IS NULL AND trashed_at IS NULL AND id IN ({ids})",
            Some(&now),
            &subtree_without_root,
        )?;
        let subtree_note_ids = note_ids_for_nodes(&tx, &subtree_without_root)?;
        if !subtree_note_ids.is_empty() {
            exec_ids(
                &tx,
                "UPDATE notes SET trashed_at=?1,updated_at=?1,is_dirty=1,restore_pending_at=NULL, \
                 deleted_from_parent_id=COALESCE(deleted_from_parent_id,parent_id) \
                 WHERE deleted_at IS NULL AND trashed_at IS NULL AND id IN ({ids})",
                Some(&now),
                &subtree_note_ids,
            )?;
            note_ids.extend(subtree_note_ids);
        }
    }
    tx.commit()?;
    Ok(TrashMoveOutcome { root_id: id.to_string(), trashed_at: now, already_trashed: false, note_ids })
}

/// 从回收站恢复（唯一显式例外，AGENTS §3#4）：移回 deleted_from_parent_id，
/// 根与子树都写 restore_pending_at + 清 cloud_deleted，并退役未结算墓碑
/// （deleted_notes.purged_at IS NULL，F-10/D4）。
///
/// 落点：笔记本 -> 根层；note/group -> 原父；原父缺失/已删/在回收站 -> 兜底笔记本（fell_back=true）。
/// 第一版限制：原父属于日记空间且已不可用时明确报错，不静默丢回知识库（缺 ensureDiaryGroupsForRestore）。
pub fn restore_trash_node(conn: &mut Connection, id: &str) -> WriteResult<RestoreOutcome> {
    let node = fetch_node(conn, id)?;
    if node.deleted_at.is_some() || node.parent_id.as_deref() != Some(TRASH_NOTEBOOK_ID) {
        return Err(WriteError::NotFound(format!("回收站节点不存在: {id}")));
    }

    let mut fell_back = false;
    let mut parent_id: Option<String> = if node.node_type == "notebook" {
        None
    } else {
        node.deleted_from_parent_id.clone()
    };
    if node.node_type != "notebook" {
        let needs_fallback = match parent_id.as_deref() {
            None => true,
            Some(TRASH_NOTEBOOK_ID) => true,
            Some(candidate) => !parent_is_available(conn, candidate)?,
        };
        if needs_fallback {
            let diary_origin = match parent_id.as_deref() {
                Some(candidate) => diary_origin_notebook_of(conn, candidate)?,
                None => None,
            };
            if let Some(diary_notebook) = diary_origin {
                return Err(WriteError::InvalidInput(format!(
                    "日记条目回不到原分组（日记本 {diary_notebook}）：第一版暂不支持恢复时补建年/月分组，请先在日记里打开该日期再恢复: {id}"
                )));
            }
            parent_id = Some(resolve_fallback_notebook(conn)?);
            fell_back = true;
        }
    }

    let now = now_iso();
    let tx = conn.transaction()?;
    // 子树集合必须在改动根之前算（根 parent 变化会影响 parent 边）。
    let subtree = flattened_subtree_ids(&tx, id)?;
    let subtree_ids: Vec<String> =
        subtree.into_iter().filter(|candidate| candidate != id).collect();

    if let Some(note_id) = node.note_file_id.as_deref() {
        tx.execute(
            "UPDATE notes SET parent_id=?1,trashed_at=NULL,deleted_from_parent_id=NULL,updated_at=?2,is_dirty=1,is_purged=0,restore_pending_at=?2,cloud_deleted=0 \
             WHERE id=?3",
            params![parent_id.as_deref(), &now, note_id],
        )?;
    }
    tx.execute(
        "UPDATE tree_nodes SET parent_id=?1,trashed_at=NULL,deleted_from_parent_id=NULL,updated_at=?2,is_dirty=1,is_purged=0,cloud_deleted=0 \
         WHERE id=?3",
        params![parent_id.as_deref(), &now, id],
    )?;

    let mut subtree_note_ids = Vec::new();
    if !subtree_ids.is_empty() {
        exec_ids(
            &tx,
            "UPDATE tree_nodes SET parent_id=COALESCE(deleted_from_parent_id,parent_id),trashed_at=NULL,deleted_from_parent_id=NULL,updated_at=?1,is_dirty=1,cloud_deleted=0 \
             WHERE deleted_at IS NULL AND id IN ({ids})",
            Some(&now),
            &subtree_ids,
        )?;
        subtree_note_ids = note_ids_for_nodes(&tx, &subtree_ids)?;
        if !subtree_note_ids.is_empty() {
            exec_ids(
                &tx,
                "UPDATE notes SET parent_id=COALESCE(deleted_from_parent_id,parent_id),trashed_at=NULL,deleted_from_parent_id=NULL,updated_at=?1,is_dirty=1,restore_pending_at=?1,cloud_deleted=0 \
                 WHERE deleted_at IS NULL AND id IN ({ids})",
                Some(&now),
                &subtree_note_ids,
            )?;
        }
    }

    let mut revive: Vec<String> = vec![id.to_string()];
    if let Some(note_id) = node.note_file_id.clone() {
        revive.push(note_id);
    }
    revive.extend(subtree_ids);
    revive.extend(subtree_note_ids);
    exec_ids(
        &tx,
        "DELETE FROM deleted_notes WHERE purged_at IS NULL AND id IN ({ids})",
        None,
        &revive,
    )?;

    let parent_title = match parent_id.as_deref() {
        Some(value) => tx
            .query_row("SELECT title FROM tree_nodes WHERE id=?1", [value], |row| row.get::<_, String>(0))
            .optional()?
            .unwrap_or_default(),
        None => String::new(),
    };
    tx.commit()?;
    Ok(RestoreOutcome { node_id: id.to_string(), parent_id, parent_title, fell_back })
}

/// 彻底删除（purge，无墓碑可恢复）：整棵子树（parent 边 ∪ 扁平化 dfp 边）物理删除。
///
/// 精确语义（对齐 trashLifecycle.purgeTrashItem）：
/// - 每个 note 节点写 deleted_notes 墓碑（purged_at = now，node_type='note'），folder/group 写
///   node_type='folder'（防远端索引把已删目录重新导入）；
/// - 删 notes / tree_nodes / note_history / orphan_assets 行；
/// - 事务提交后删文件：该 id 的全部候选正文路径（notes/ usheets/ bitables/ boards/ inks/，
///   防 kind 变更残留）+ note-assets/{id}/ + history/{id}/；文件失败只记录不回滚（同 TS）；
/// - 不删 deleted_notes（墓碑就是它的产物）。
pub fn purge_trash_node(conn: &mut Connection, root: &Path, id: &str) -> WriteResult<PurgeOutcome> {
    if id == TRASH_NOTEBOOK_ID {
        return Err(WriteError::InvalidInput("不能彻底删除回收站笔记本".to_string()));
    }
    if !node_in_trash_subtree(conn, id)? {
        return Err(WriteError::NotFound(format!("回收站节点不存在: {id}")));
    }
    let node = fetch_node(conn, id)?;
    assert_not_diary_notebook(&node, "彻底删除")?;

    let ids = flattened_subtree_ids(conn, id)?;
    let now = now_iso();
    let mut removed_notes: Vec<String> = Vec::new();
    let mut file_paths: Vec<PathBuf> = Vec::new();
    let mut tombstones = 0usize;

    let tx = conn.transaction()?;
    for node_id in &ids {
        let note_file_id: Option<String> = tx
            .query_row("SELECT note_file_id FROM tree_nodes WHERE id=?1", [node_id], |row| {
                row.get::<_, Option<String>>(0)
            })
            .optional()?
            .flatten();
        let Some(note_id) = note_file_id else {
            let folder: Option<(String, Option<String>, i64, String)> = tx
                .query_row(
                    "SELECT title,parent_id,sort_order,updated_at FROM tree_nodes WHERE id=?1",
                    [node_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()?;
            if let Some((title, parent, sort_order, updated)) = folder {
                write_tombstone(&tx, node_id, &title, parent.as_deref(), sort_order, &updated, &now, "folder")?;
                tombstones += 1;
            }
            tx.execute("DELETE FROM tree_nodes WHERE id=?1", [node_id])?;
            continue;
        };

        if !is_safe_path_segment(&note_id) {
            return Err(WriteError::InvalidId(format!("无效的回收站笔记 ID: {note_id}")));
        }
        let meta: Option<(String, Option<String>, i64, String)> = tx
            .query_row(
                "SELECT title,parent_id,sort_order,updated_at FROM notes WHERE id=?1",
                [&note_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let (title, parent, sort_order, updated) = match meta {
            Some(values) => values,
            None => {
                // notes 行缺失（历史漂移）：墓碑元数据从 tree_nodes 兜底，绝不跳过墓碑。
                let fallback: Option<(String, Option<String>, i64, String)> = tx
                    .query_row(
                        "SELECT title,parent_id,sort_order,updated_at FROM tree_nodes WHERE id=?1",
                        [node_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .optional()?;
                let Some(values) = fallback else {
                    tx.execute("DELETE FROM tree_nodes WHERE id=?1", [node_id])?;
                    continue;
                };
                values
            }
        };
        write_tombstone(&tx, &note_id, &title, parent.as_deref(), sort_order, &updated, &now, "note")?;
        tombstones += 1;
        tx.execute("DELETE FROM note_history WHERE note_id=?1", [&note_id])?;
        tx.execute("DELETE FROM orphan_assets WHERE note_id=?1", [&note_id])?;
        tx.execute("DELETE FROM notes WHERE id=?1", [&note_id])?;
        tx.execute("DELETE FROM tree_nodes WHERE id=?1", [node_id])?;
        removed_notes.push(note_id.clone());
        file_paths.extend(candidate_body_paths(root, &note_id));
        file_paths.push(assets_dir(root, &note_id));
        file_paths.push(root.join("history").join(&note_id));
    }
    tx.commit()?;

    let mut removed_files = Vec::new();
    let mut failed_files = Vec::new();
    for path in &file_paths {
        let outcome = if path.is_dir() {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        };
        match outcome {
            Ok(()) => removed_files.push(path.to_string_lossy().to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => failed_files.push(format!("{}: {error}", path.display())),
        }
    }

    Ok(PurgeOutcome {
        root_id: id.to_string(),
        removed_nodes: ids.len(),
        removed_notes,
        tombstones,
        removed_files,
        failed_files,
    })
}

// ---------------------------------------------------------------------------
// 空正文模板（与 src/core 各 kind 的“新建正文”同构）
// ---------------------------------------------------------------------------

/// 新建正文。doc = Lake 空段落（与 emptyLakeBody 同字节）；其余 kind 是最小合法 JSON 骨架。
///
/// 说明（不要在 Rust 侧逐字复制 TS 的全量默认值）：
/// - usheet：{kind,version,workbook}，35x16 空网格 + 自动行高标记；不写 defaultStyle.ff
///   （那是 usheetKernelContract 的规范化目标，首次保存会补齐；结构仍可被 parseUsheetBody/Univer 接受）。
/// - bitable：{kind,version,tables,activeTableId}，1 张表 + 1 个文本字段 + 1 个表格视图（无预置记录；
///   TS 的 3 条空白记录带创建时间戳，Rust 侧不伪造时间）。
/// - board / ink：与 emptyBoardBody / emptyInkBody 逐字节相同（纯常量，零漂移风险）。
pub fn default_note_body(kind: &str, note_id: &str) -> WriteResult<String> {
    match kind {
        "doc" => Ok(format!("<p id=\"{note_id}-body\" class=\"ne-p\"><br></p>")),
        "usheet" => Ok(usheet_skeleton()),
        "bitable" => Ok(bitable_skeleton()),
        "board" => Ok(
            r#"{"kind":"board","version":1,"engine":"drawnix","preset":"drawing","elements":[]}"#
                .to_string(),
        ),
        "ink" => Ok(
            r#"{"kind":"ink","version":4,"pages":[{"id":"page-1","width":794,"height":1123,"background":"blank","strokes":[]}]}"#
                .to_string(),
        ),
        other => Err(WriteError::InvalidInput(format!("不支持的文档类型: {other}"))),
    }
}

fn usheet_skeleton() -> String {
    let row_data: serde_json::Map<String, serde_json::Value> = (0..USHEET_DEFAULT_ROWS)
        .map(|row| (row.to_string(), serde_json::json!({ "ia": 1 })))
        .collect();
    serde_json::json!({
        "kind": "usheet",
        "version": 1,
        "workbook": {
            "id": "workbook",
            "name": "表格",
            "sheetOrder": ["s1"],
            "sheets": {
                "s1": {
                    "id": "s1",
                    "name": "Sheet1",
                    "rowCount": USHEET_DEFAULT_ROWS,
                    "columnCount": USHEET_DEFAULT_COLUMNS,
                    "defaultColumnWidth": 88,
                    "defaultRowHeight": 24,
                    "rowData": row_data,
                    "cellData": {}
                }
            }
        }
    })
    .to_string()
}

fn bitable_skeleton() -> String {
    serde_json::json!({
        "kind": "bitable",
        "version": 1,
        "tables": [{
            "id": "tbl-1",
            "name": "数据表 1",
            "fields": [{ "id": "fld-1", "name": "文本", "type": "text" }],
            "records": [],
            "views": [{ "id": "vew-1", "name": "表格", "type": "grid", "rowHeight": "low" }],
            "activeViewId": "vew-1"
        }],
        "activeTableId": "tbl-1"
    })
    .to_string()
}

// ---------------------------------------------------------------------------
// Store 集成（不碰私有字段：只用 pub lock() / workspace_root()）
// ---------------------------------------------------------------------------

/// 用 Store 的公开方法拿到一次写平面（持 MutexGuard，一次写只锁一次库）。
///
/// 用法：
///   use lakex_core::{CreateNote, StoreWritePlane};
///   let mut plane = store.write_plane()?;
///   let node = plane.create_note(&CreateNote { .. })?;
pub trait StoreWritePlane {
    fn write_plane(&self) -> WriteResult<WritePlaneGuard<'_>>;
}

impl StoreWritePlane for Store {
    fn write_plane(&self) -> WriteResult<WritePlaneGuard<'_>> {
        Ok(WritePlaneGuard { conn: self.lock()?, root: self.workspace_root() })
    }
}

/// 持有工作区连接锁的写句柄；生命周期内串行执行一条写命令。
pub struct WritePlaneGuard<'a> {
    conn: MutexGuard<'a, Connection>,
    root: &'a Path,
}

impl WritePlaneGuard<'_> {
    /// Diary entries live under a fixed diary notebook and deliberately bypass the
    /// generic create-note guard (`Diary notebook cannot create notes`).
    pub fn create_diary_note(&mut self, id: &str, title: &str, parent_id: &str) -> WriteResult<()> {
        if !is_safe_path_segment(id) { return Err(WriteError::InvalidInput("invalid diary id".to_string())); }
        let now = now_iso();
        let body = "<p></p>".to_string();
        let path = note_body_path(self.root, "doc", id);
        if let Some(dir) = path.parent() { fs::create_dir_all(dir)?; }
        fs::write(&path, body.as_bytes())?;
        self.conn.execute(
            "INSERT INTO notes(id,title,parent_id,sort_order,updated_at,is_dirty,kind,text_cache) VALUES(?1,?2,?3,0,?4,1,'doc',?5)",
            params![id, title, parent_id, now, body],
        )?;
        self.conn.execute(
            "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,is_conflict,is_purged,is_dirty,cloud_deleted,icon,space) VALUES(?1,?2,?3,'note',?4,?1,0,?5,?5,0,0,1,0,NULL,NULL)",
            params![id, WORKSPACE_ID, parent_id, title, now],
        )?;
        crate::store::upsert_search_row(&self.conn, id, title, &body)?;
        Ok(())
    }

    pub fn find_child_id(&self, parent_id: Option<&str>, title: &str, node_type: &str) -> WriteResult<Option<String>> {
        self.conn.query_row(
            "SELECT id FROM tree_nodes WHERE parent_id IS ?1 AND title=?2 AND node_type=?3 AND deleted_at IS NULL LIMIT 1",
            params![parent_id, title, node_type],
            |row| row.get(0),
        ).optional().map_err(WriteError::from)
    }

    pub fn find_or_create_child(&mut self, parent_id: Option<&str>, title: &str, node_type: &str, space: Option<&str>) -> WriteResult<String> {
        if let Some(id) = self.find_child_id(parent_id, title, node_type)? { return Ok(id); }
        let id = format!("diary-{}-{}", chrono::Utc::now().timestamp_millis(), std::process::id());
        self.create_folder(&CreateFolder { id: &id, title, parent_id, node_type, space, sort_order: None })?;
        Ok(id)
    }

    pub fn create_note(&mut self, input: &CreateNote<'_>) -> WriteResult<TreeNode> {
        create_note(&mut self.conn, self.root, input)
    }

    pub fn create_folder(&mut self, input: &CreateFolder<'_>) -> WriteResult<TreeNode> {
        create_folder(&mut self.conn, input)
    }

    pub fn rename_tree_node(&mut self, id: &str, title: &str) -> WriteResult<TreeNode> {
        rename_tree_node(&mut self.conn, id, title)
    }

    pub fn set_note_locked(&mut self, id: &str, locked: bool) -> WriteResult<()> {
        set_note_locked(&mut self.conn, id, locked)
    }

    pub fn set_node_icon(&mut self, id: &str, icon: Option<&str>) -> WriteResult<TreeNode> {
        set_node_icon(&mut self.conn, id, icon)
    }

    pub fn reorder_tree_nodes(&mut self, parent_id: Option<&str>, ordered_ids: &[String]) -> WriteResult<()> {
        reorder_tree_nodes(&mut self.conn, parent_id, ordered_ids)
    }

    pub fn move_tree_node(
        &mut self,
        id: &str,
        new_parent_id: Option<&str>,
        sort_order: Option<i64>,
    ) -> WriteResult<TreeNode> {
        move_tree_node(&mut self.conn, id, new_parent_id, sort_order)
    }

    pub fn soft_delete_tree_node(&mut self, id: &str) -> WriteResult<TrashMoveOutcome> {
        soft_delete_tree_node(&mut self.conn, id)
    }

    pub fn restore_trash_node(&mut self, id: &str) -> WriteResult<RestoreOutcome> {
        restore_trash_node(&mut self.conn, id)
    }

    pub fn purge_trash_node(&mut self, id: &str) -> WriteResult<PurgeOutcome> {
        purge_trash_node(&mut self.conn, self.root, id)
    }

    pub fn empty_trash(&mut self) -> WriteResult<crate::contracts::EmptyTrashOutcome> {
        empty_trash(&mut self.conn, self.root)
    }
}

// ---------------------------------------------------------------------------
// 内部：基础查询/工具
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct NodeRow {
    id: String,
    parent_id: Option<String>,
    node_type: String,
    note_file_id: Option<String>,
    trashed_at: Option<String>,
    deleted_from_parent_id: Option<String>,
    deleted_at: Option<String>,
    is_purged: bool,
    space: Option<String>,
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// 单路径段校验（与 src/core/storeUtils.ts:isSafePathSegment 同口径，防止 ../ 逃逸工作区）。
pub fn is_safe_path_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment.contains('/')
        && !segment.contains('\\')
        && !segment.chars().any(char::is_control)
}

fn validate_note_kind(kind: &str) -> WriteResult<&'static str> {
    NOTE_KINDS
        .iter()
        .copied()
        .find(|candidate| *candidate == kind)
        .ok_or_else(|| WriteError::InvalidInput(format!("不支持的文档类型: {kind}")))
}

fn row_exists(conn: &Connection, table: &str, id: &str) -> WriteResult<bool> {
    if !matches!(table, "notes" | "tree_nodes" | "deleted_notes") {
        return Err(WriteError::InvalidInput(format!("内部错误：未知表 {table}")));
    }
    let sql = format!("SELECT 1 FROM {table} WHERE id=?1 LIMIT 1");
    let found: Option<i64> = conn.query_row(&sql, [id], |row| row.get(0)).optional()?;
    Ok(found.is_some())
}

fn fetch_node(conn: &Connection, id: &str) -> WriteResult<NodeRow> {
    conn.query_row(
        "SELECT id,parent_id,node_type,note_file_id,sort_order,title,trashed_at,deleted_from_parent_id,deleted_at,is_purged,space \
         FROM tree_nodes WHERE id=?1",
        [id],
        |row| {
            Ok(NodeRow {
                id: row.get(0)?,
                parent_id: row.get(1)?,
                node_type: row.get(2)?,
                note_file_id: row.get(3)?,
                trashed_at: row.get(6)?,
                deleted_from_parent_id: row.get(7)?,
                deleted_at: row.get(8)?,
                is_purged: row.get::<_, i64>(9)? != 0,
                space: row.get(10)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| WriteError::NotFound(format!("节点不存在: {id}")))
}

fn read_tree_node(conn: &Connection, id: &str) -> WriteResult<TreeNode> {
    conn.query_row(
        "SELECT t.id,t.workspace_id,t.parent_id,t.node_type,t.title,t.note_file_id,t.sort_order, \
                t.created_at,t.updated_at,t.is_conflict,t.is_purged,t.is_dirty,t.cloud_deleted, \
                t.icon,t.space,n.kind \
         FROM tree_nodes t LEFT JOIN notes n ON n.id = t.note_file_id \
         WHERE t.id=?1 AND t.deleted_at IS NULL",
        [id],
        |row| {
            Ok(TreeNode {
                id: row.get(0)?,
                workspace_id: row.get(1)?,
                parent_id: row.get(2)?,
                node_type: row.get(3)?,
                title: row.get(4)?,
                note_file_id: row.get(5)?,
                sort_order: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
                is_conflict: row.get::<_, i64>(9)? != 0,
                is_purged: Some(row.get::<_, i64>(10)? != 0),
                is_dirty: Some(row.get::<_, i64>(11)? != 0),
                cloud_deleted: Some(row.get::<_, i64>(12)? != 0),
                icon: row.get(13)?,
                space: row.get(14)?,
                kind: row.get(15)?,
                description: None,
                summary: None,
            })
        },
    )
    .optional()?
    .ok_or_else(|| WriteError::NotFound(format!("节点不存在: {id}")))
}

/// 用户写守卫（AGENTS §3#23 / F04 / G1-G18）：回收站/purged 一律 fail-closed。
fn ensure_writable_node(conn: &Connection, id: &str) -> WriteResult<NodeRow> {
    let node = fetch_node(conn, id)?;
    if node.deleted_at.is_some() {
        return Err(WriteError::NotFound(format!("节点不存在: {id}")));
    }
    let note_purged = match node.note_file_id.as_deref() {
        Some(note_id) => conn
            .query_row("SELECT is_purged FROM notes WHERE id=?1", [note_id], |row| {
                row.get::<_, i64>(0)
            })
            .optional()?
            .map(|value| value != 0)
            .unwrap_or(false),
        None => false,
    };
    if node.trashed_at.is_some()
        || node.parent_id.as_deref() == Some(TRASH_NOTEBOOK_ID)
        || node.is_purged
        || note_purged
    {
        return Err(WriteError::InvalidInput(format!(
            "节点已在回收站或已被删除，不能修改；请先显式恢复: {id}"
        )));
    }
    Ok(node)
}

fn next_sort_order(conn: &Connection, parent_id: Option<&str>) -> WriteResult<i64> {
    let max: Option<i64> = conn.query_row(
        "SELECT MAX(sort_order) FROM tree_nodes WHERE workspace_id=?1 AND parent_id IS ?2 AND deleted_at IS NULL",
        params![WORKSPACE_ID, parent_id],
        |row| row.get(0),
    )?;
    Ok(max.unwrap_or(-1) + 1)
}

fn shift_siblings_from(
    conn: &Connection,
    parent_id: Option<&str>,
    from: i64,
    now: &str,
) -> WriteResult<()> {
    conn.execute(
        "UPDATE tree_nodes SET sort_order=sort_order+1,updated_at=?1,is_dirty=1 \
         WHERE workspace_id=?2 AND parent_id IS ?3 AND sort_order>=?4 AND deleted_at IS NULL",
        params![now, WORKSPACE_ID, parent_id, from],
    )?;
    conn.execute(
        "UPDATE notes SET sort_order=sort_order+1,updated_at=?1,is_dirty=1 \
         WHERE parent_id IS ?2 AND sort_order>=?3 AND deleted_at IS NULL",
        params![now, parent_id, from],
    )?;
    Ok(())
}

fn reorder_siblings(
    conn: &Connection,
    parent_id: Option<&str>,
    moving_id: &str,
    position: Option<i64>,
    now: &str,
) -> WriteResult<()> {
    let mut children: Vec<String> = {
        let mut statement = conn.prepare(
            "SELECT id FROM tree_nodes WHERE workspace_id=?1 AND parent_id IS ?2 AND deleted_at IS NULL AND trashed_at IS NULL \
             ORDER BY sort_order,id",
        )?;
        let rows = statement.query_map(params![WORKSPACE_ID, parent_id], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    children.retain(|candidate| candidate != moving_id);
    let index = match position {
        Some(value) => (value.max(0) as usize).min(children.len()),
        None => children.len(),
    };
    children.insert(index, moving_id.to_string());
    for (order, child_id) in children.iter().enumerate() {
        conn.execute(
            "UPDATE tree_nodes SET sort_order=?1,updated_at=?2,is_dirty=1 WHERE id=?3 AND deleted_at IS NULL",
            params![order as i64, now, child_id],
        )?;
        conn.execute(
            "UPDATE notes SET sort_order=?1,updated_at=?2,is_dirty=1 \
             WHERE id=(SELECT note_file_id FROM tree_nodes WHERE id=?3) AND deleted_at IS NULL",
            params![order as i64, now, child_id],
        )?;
    }
    Ok(())
}

/// parent 边的后代集合（含自身；UNION 防环，供移动守卫用）。
fn subtree_ids_parent_edges(conn: &Connection, root_id: &str) -> WriteResult<Vec<String>> {
    let mut statement = conn.prepare(
        "WITH RECURSIVE subtree(id) AS ( \
           SELECT ?1 \
           UNION \
           SELECT t.id FROM tree_nodes t JOIN subtree s ON t.parent_id = s.id WHERE t.deleted_at IS NULL \
         ) SELECT id FROM subtree",
    )?;
    let rows = statement.query_map([root_id], |row| row.get::<_, String>(0))?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(WriteError::from)
}

/// purge/restore 共用的子树集合：parent_id 边 ∪ deleted_from_parent_id + trashed_at 边
/// （被同步扁平化成回收站容器的后代；trashLifecycle.flattenedSubtreeIds 同口径）。
fn flattened_subtree_ids(conn: &Connection, root_id: &str) -> WriteResult<Vec<String>> {
    let mut statement = conn.prepare(
        "WITH RECURSIVE subtree(id) AS ( \
           SELECT ?1 \
           UNION \
           SELECT t.id FROM tree_nodes t JOIN subtree s \
             ON t.parent_id = s.id OR (t.deleted_from_parent_id = s.id AND t.trashed_at IS NOT NULL) \
           WHERE t.deleted_at IS NULL \
         ) SELECT id FROM subtree",
    )?;
    let rows = statement.query_map([root_id], |row| row.get::<_, String>(0))?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(WriteError::from)
}

fn note_ids_for_nodes(conn: &Connection, ids: &[String]) -> WriteResult<Vec<String>> {
    let mut note_ids: Vec<String> = Vec::new();
    for chunk in ids.chunks(ID_CHUNK) {
        let placeholders = numbered_placeholders(1, chunk.len());
        let sql = format!(
            "SELECT note_file_id FROM tree_nodes WHERE note_file_id IS NOT NULL AND deleted_at IS NULL AND id IN ({placeholders})"
        );
        let mut statement = conn.prepare(&sql)?;
        let mut rows = statement.query(params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            note_ids.push(row.get::<_, String>(0)?);
        }
    }
    Ok(note_ids)
}

fn numbered_placeholders(start: usize, count: usize) -> String {
    (start..start + count)
        .map(|index| format!("?{index}"))
        .collect::<Vec<_>>()
        .join(",")
}

/// 动态 id 列表的批量 UPDATE/DELETE：template 里用 {ids} 占位；
/// first = ?1 的公共值（如 now），其余按 id 绑定。
fn exec_ids(
    conn: &Connection,
    template: &str,
    first: Option<&str>,
    ids: &[String],
) -> WriteResult<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    let mut total = 0usize;
    for chunk in ids.chunks(ID_CHUNK) {
        let start = if first.is_some() { 2 } else { 1 };
        let sql = template.replace("{ids}", &numbered_placeholders(start, chunk.len()));
        let mut values: Vec<Value> = Vec::with_capacity(chunk.len() + 1);
        if let Some(value) = first {
            values.push(Value::Text(value.to_string()));
        }
        values.extend(chunk.iter().cloned().map(Value::Text));
        total += conn.execute(&sql, params_from_iter(values.iter()))?;
    }
    Ok(total)
}

fn write_body_atomic(path: &Path, content: &str) -> WriteResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file_name = path.file_name().and_then(|name| name.to_str()).unwrap_or("note-body");
    let temporary = path.with_file_name(format!(".{file_name}.lakex-write.tmp"));
    fs::write(&temporary, content.as_bytes())?;
    // Windows 的 rename 不覆盖已存在目标：残留半成品先删（Unix 下 rename 原子替换，不需要）。
    if cfg!(windows) && path.exists() {
        let _ = fs::remove_file(path);
    }
    match fs::rename(&temporary, path) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            Err(WriteError::Io(error))
        }
    }
}

fn candidate_body_paths(root: &Path, note_id: &str) -> Vec<PathBuf> {
    NOTE_KINDS
        .iter()
        .map(|kind| note_body_path(root, kind, note_id))
        .collect()
}

// ---------------------------------------------------------------------------
// 内部：树/日记守卫
// ---------------------------------------------------------------------------

fn assert_parent_compatible(
    conn: &Connection,
    parent_id: Option<&str>,
    child_type: &str,
) -> WriteResult<()> {
    if parent_id == Some(TRASH_NOTEBOOK_ID) {
        return Err(WriteError::InvalidInput(
            "回收站是隐藏笔记本，不能直接作为父目录（删除请走删除操作）".to_string(),
        ));
    }
    if child_type == "notebook" {
        if parent_id.is_some() {
            return Err(WriteError::InvalidInput("笔记本只能位于根层".to_string()));
        }
        return Ok(());
    }
    let Some(parent) = parent_id else {
        return Err(WriteError::InvalidInput("note/group 必须位于目录节点下".to_string()));
    };
    let row: Option<(Option<String>, i64)> = conn
        .query_row(
            "SELECT trashed_at,is_purged FROM tree_nodes WHERE id=?1 AND deleted_at IS NULL",
            [parent],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((trashed_at, purged)) = row else {
        return Err(WriteError::NotFound(format!("父节点不存在: {parent}")));
    };
    if trashed_at.is_some() || purged != 0 {
        return Err(WriteError::InvalidInput(format!(
            "父节点在回收站或已被删除，不能作为父目录: {parent}"
        )));
    }
    Ok(())
}

/// 沿 parent 链找 space='diary' 的笔记本（electron/diaryAncestry.ts 同口径；UNION 防环）。
fn diary_notebook_of(conn: &Connection, id: &str) -> WriteResult<Option<String>> {
    conn.query_row(
        "WITH RECURSIVE chain(id,parent_id,node_type,space) AS ( \
           SELECT id,parent_id,node_type,space FROM tree_nodes WHERE id=?1 AND deleted_at IS NULL \
           UNION \
           SELECT t.id,t.parent_id,t.node_type,t.space FROM tree_nodes t JOIN chain c ON t.id=c.parent_id \
         ) SELECT id FROM chain WHERE node_type='notebook' AND space=?2 LIMIT 1",
        params![id, DIARY_FOLDER_SPACE],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(WriteError::from)
}

/// 沿原始父链（COALESCE(deleted_from_parent_id,parent_id)）找日记本（trashDiaryOrigin 语义），
/// 用于恢复落点判定；变体勿合并（AGENTS §3#25 / 两处注释互引）。
fn diary_origin_notebook_of(conn: &Connection, id: &str) -> WriteResult<Option<String>> {
    conn.query_row(
        "WITH RECURSIVE chain(id,parent_id,deleted_from_parent_id,node_type,space) AS ( \
           SELECT id,parent_id,deleted_from_parent_id,node_type,space FROM tree_nodes WHERE id=?1 \
           UNION \
           SELECT t.id,t.parent_id,t.deleted_from_parent_id,t.node_type,t.space FROM tree_nodes t \
             JOIN chain c ON t.id = COALESCE(c.deleted_from_parent_id, c.parent_id) \
         ) SELECT id FROM chain WHERE node_type='notebook' AND space=?2 LIMIT 1",
        params![id, DIARY_FOLDER_SPACE],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(WriteError::from)
}

fn assert_not_diary_notebook(node: &NodeRow, action: &str) -> WriteResult<()> {
    if node.node_type == "notebook" && node.space.as_deref() == Some(DIARY_FOLDER_SPACE) {
        return Err(WriteError::InvalidInput(format!(
            "日记本是固定特殊笔记本，不能{action}；只允许把里面的单篇日记转成文档移出: {}",
            node.id
        )));
    }
    Ok(())
}

fn assert_not_diary_content(conn: &Connection, id: &str, action: &str) -> WriteResult<()> {
    match diary_notebook_of(conn, id)? {
        Some(diary_notebook) if diary_notebook != id => Err(WriteError::InvalidInput(format!(
            "日记里的分组与日记条目不能{action}（只有日记本本身可以）: {id}"
        ))),
        _ => Ok(()),
    }
}

fn assert_diary_create_target(conn: &Connection, parent_id: &str, action: &str) -> WriteResult<()> {
    if diary_notebook_of(conn, parent_id)?.is_some() {
        return Err(WriteError::InvalidInput(format!(
            "日记本空间不能{action}（只支持把单篇日记转成文档/小记移出）: {parent_id}"
        )));
    }
    Ok(())
}

fn assert_diary_move(conn: &Connection, node: &NodeRow, target: Option<&str>) -> WriteResult<()> {
    let moving_diary = diary_notebook_of(conn, &node.id)?;
    let target_diary = match target {
        Some(value) => diary_notebook_of(conn, value)?,
        None => None,
    };
    if moving_diary.as_deref() == Some(node.id.as_str()) {
        return Err(WriteError::InvalidInput(format!(
            "日记本是固定特殊笔记本，不能移动；只允许把里面的单篇日记转成文档移出: {}",
            node.id
        )));
    }
    if moving_diary.is_some() && node.node_type != "note" {
        return Err(WriteError::InvalidInput(format!(
            "日记里的分组不能移动；只允许把单篇日记转成文档移出: {}",
            node.id
        )));
    }
    if moving_diary.is_some() && target_diary.is_some() {
        return Err(WriteError::InvalidInput(format!(
            "日记内容顺序是派生的，不能调整位置/排序: {}",
            node.id
        )));
    }
    if target_diary.is_some() {
        return Err(WriteError::InvalidInput(format!(
            "日记本不能作为移动目标（不支持把文档移入日记空间）: {}",
            target.unwrap_or_default()
        )));
    }
    Ok(())
}

fn parent_is_available(conn: &Connection, id: &str) -> WriteResult<bool> {
    let row: Option<(Option<String>, Option<String>, i64)> = conn
        .query_row(
            "SELECT parent_id,trashed_at,is_purged FROM tree_nodes WHERE id=?1 AND deleted_at IS NULL",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    Ok(match row {
        Some((parent_id, trashed_at, purged)) => {
            trashed_at.is_none() && purged == 0 && parent_id.as_deref() != Some(TRASH_NOTEBOOK_ID)
        }
        None => false,
    })
}

/// 兜底父笔记本（AGENTS §3#12：固定 id 优先 -> 任意普通笔记本 -> 惰性创建「未分类」）。
fn resolve_fallback_notebook(conn: &Connection) -> WriteResult<String> {
    if row_exists(conn, "tree_nodes", FALLBACK_NOTEBOOK_ID)? {
        return Ok(FALLBACK_NOTEBOOK_ID.to_string());
    }
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM tree_nodes WHERE node_type='notebook' AND deleted_at IS NULL \
             AND id != ?1 AND (parent_id IS NULL OR parent_id != ?1) AND (space IS NULL OR space != ?2) \
             ORDER BY sort_order LIMIT 1",
            params![TRASH_NOTEBOOK_ID, DIARY_FOLDER_SPACE],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let now = now_iso();
    let sort_order = next_sort_order(conn, None)?;
    conn.execute(
        "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,deleted_at,is_dirty,is_conflict,icon) \
         VALUES(?1,?2,NULL,'notebook',?3,NULL,?4,?5,?5,NULL,1,0,'X')",
        params![FALLBACK_NOTEBOOK_ID, WORKSPACE_ID, FALLBACK_NOTEBOOK_TITLE, sort_order, &now],
    )?;
    Ok(FALLBACK_NOTEBOOK_ID.to_string())
}

/// 节点是否在回收站子树内（祖先链含回收站笔记本；UNION 防环）。
fn node_in_trash_subtree(conn: &Connection, id: &str) -> WriteResult<bool> {
    let found: Option<i64> = conn
        .query_row(
            "WITH RECURSIVE chain(id,parent_id) AS ( \
               SELECT id,parent_id FROM tree_nodes WHERE id=?1 AND deleted_at IS NULL \
               UNION \
               SELECT t.id,t.parent_id FROM tree_nodes t JOIN chain c ON t.id=c.parent_id \
             ) SELECT 1 FROM chain WHERE id=?2 LIMIT 1",
            params![id, TRASH_NOTEBOOK_ID],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

#[allow(clippy::too_many_arguments)]
fn write_tombstone(
    conn: &Connection,
    id: &str,
    title: &str,
    parent_id: Option<&str>,
    sort_order: i64,
    updated_at: &str,
    now: &str,
    node_type: &str,
) -> WriteResult<()> {
    conn.execute(
        "INSERT INTO deleted_notes(id,title,parent_id,sort_order,updated_at,deleted_at,purged_at,node_type) \
         VALUES(?1,?2,?3,?4,?5,?6,?6,?7) \
         ON CONFLICT(id) DO UPDATE SET title=excluded.title,parent_id=excluded.parent_id, \
           sort_order=excluded.sort_order,updated_at=excluded.updated_at,deleted_at=excluded.deleted_at, \
           purged_at=excluded.purged_at,node_type=excluded.node_type",
        params![id, title, parent_id, sort_order, updated_at, now, node_type],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 真实 schema（列/约束取自 electron/schemaInit.ts，未发明新列）。
    const SCHEMA: &str = r#"
        CREATE TABLE notes (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, parent_id TEXT,
          sort_order INTEGER NOT NULL, updated_at TEXT NOT NULL,
          is_conflict INTEGER NOT NULL DEFAULT 0,
          deleted_at TEXT,
          kind TEXT NOT NULL DEFAULT 'doc',
          is_locked INTEGER NOT NULL DEFAULT 0,
          locked_at TEXT,
          md_cache TEXT,
          text_cache TEXT,
          restore_pending_at TEXT,
          trashed_at TEXT,
          deleted_from_parent_id TEXT,
          is_purged INTEGER NOT NULL DEFAULT 0,
          is_dirty INTEGER NOT NULL DEFAULT 0,
          cloud_deleted INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE device_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE tree_nodes (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, parent_id TEXT,
          node_type TEXT NOT NULL CHECK(node_type IN ('notebook','group','note')),
          title TEXT NOT NULL, note_file_id TEXT, sort_order INTEGER NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
          is_conflict INTEGER NOT NULL DEFAULT 0,
          icon TEXT,
          space TEXT,
          trashed_at TEXT,
          deleted_from_parent_id TEXT,
          is_purged INTEGER NOT NULL DEFAULT 0,
          is_dirty INTEGER NOT NULL DEFAULT 0,
          cloud_deleted INTEGER NOT NULL DEFAULT 0,
          CHECK((node_type IN ('notebook','group') AND note_file_id IS NULL) OR (node_type = 'note' AND note_file_id IS NOT NULL))
        );
        CREATE TABLE deleted_notes (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, parent_id TEXT,
          sort_order INTEGER NOT NULL, updated_at TEXT NOT NULL,
          deleted_at TEXT NOT NULL, node_type TEXT NOT NULL DEFAULT 'note', purged_at TEXT
        );
        CREATE TABLE note_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, file_path TEXT NOT NULL,
          content_hash TEXT NOT NULL, created_at TEXT NOT NULL, size INTEGER NOT NULL,
          refs_json TEXT NOT NULL, ref_count INTEGER NOT NULL, protected_until TEXT
        );
        CREATE TABLE orphan_assets (
          id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, filename TEXT NOT NULL,
          file_path TEXT NOT NULL, size INTEGER NOT NULL, mime_type TEXT NOT NULL,
          detected_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
    "#;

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
            fs::create_dir_all(root.join("notes")).unwrap();
            let conn = Connection::open(root.join("metadata.sqlite3")).unwrap();
            conn.execute_batch(SCHEMA).unwrap();
            let now = now_iso();
            insert_tree_row(&conn, TRASH_NOTEBOOK_ID, None, "notebook", "回收站", None, 0, &now);
            insert_tree_row(&conn, "notebook-personal", None, "notebook", "个人笔记", None, 1, &now);
            Self { _temp: temp, data_root, root, conn }
        }

        fn add_folder(&self, id: &str, parent_id: Option<&str>, node_type: &str, title: &str) {
            let now = now_iso();
            let sort_order = next_sort_order(&self.conn, parent_id).unwrap();
            insert_tree_row(&self.conn, id, parent_id, node_type, title, None, sort_order, &now);
        }

        fn add_note(&self, id: &str, parent_id: &str, title: &str, kind: &str) {
            let now = now_iso();
            let sort_order = next_sort_order(&self.conn, Some(parent_id)).unwrap();
            self.conn
                .execute(
                    "INSERT INTO notes(id,title,parent_id,sort_order,updated_at,is_dirty,kind) VALUES(?1,?2,?3,?4,?5,1,?6)",
                    params![id, title, parent_id, sort_order, &now, kind],
                )
                .unwrap();
            insert_tree_row(&self.conn, id, Some(parent_id), "note", title, Some(id), sort_order, &now);
            write_body_atomic(&self.body_path(kind, id), &default_note_body(kind, id).unwrap()).unwrap();
        }

        fn set_diary(&self, id: &str) {
            self.conn.execute("UPDATE tree_nodes SET space='diary' WHERE id=?1", [id]).unwrap();
        }

        fn body_path(&self, kind: &str, id: &str) -> PathBuf {
            note_body_path(&self.root, kind, id)
        }

        fn read_body(&self, kind: &str, id: &str) -> String {
            fs::read_to_string(self.body_path(kind, id)).unwrap()
        }

        /// (parent_id, trashed_at, deleted_from_parent_id, sort_order)
        fn node(&self, id: &str) -> (Option<String>, Option<String>, Option<String>, i64) {
            self.conn
                .query_row(
                    "SELECT parent_id,trashed_at,deleted_from_parent_id,sort_order FROM tree_nodes WHERE id=?1",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .unwrap()
        }

        /// (title, parent_id, trashed_at, deleted_from_parent_id, sort_order)
        fn note(&self, id: &str) -> (String, Option<String>, Option<String>, Option<String>, i64) {
            self.conn
                .query_row(
                    "SELECT title,parent_id,trashed_at,deleted_from_parent_id,sort_order FROM notes WHERE id=?1",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
                )
                .unwrap()
        }

        fn children(&self, parent_id: Option<&str>) -> Vec<(String, i64)> {
            let mut statement = self
                .conn
                .prepare(
                    "SELECT id,sort_order FROM tree_nodes WHERE workspace_id=?1 AND parent_id IS ?2 AND deleted_at IS NULL ORDER BY sort_order,id",
                )
                .unwrap();
            let rows = statement
                .query_map(params![WORKSPACE_ID, parent_id], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap();
            rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
        }
    }

    fn insert_tree_row(
        conn: &Connection,
        id: &str,
        parent_id: Option<&str>,
        node_type: &str,
        title: &str,
        note_file_id: Option<&str>,
        sort_order: i64,
        now: &str,
    ) {
        conn.execute(
            "INSERT INTO tree_nodes(id,workspace_id,parent_id,node_type,title,note_file_id,sort_order,created_at,updated_at,deleted_at,is_dirty,is_conflict) \
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,NULL,1,0)",
            params![id, WORKSPACE_ID, parent_id, node_type, title, note_file_id, sort_order, now],
        )
        .unwrap();
    }

    #[test]
    fn create_note_inserts_rows_and_body() {
        let mut ws = TestWorkspace::new();
        let input = CreateNote {
            id: "n1",
            title: "  第一篇 ",
            parent_id: Some("notebook-personal"),
            kind: "doc",
            sort_order: None,
        };
        let node = create_note(&mut ws.conn, &ws.root, &input).unwrap();
        assert_eq!(node.id, "n1");
        assert_eq!(node.title, "第一篇");
        assert_eq!(node.parent_id.as_deref(), Some("notebook-personal"));
        assert_eq!(node.node_type, "note");
        assert_eq!(node.note_file_id.as_deref(), Some("n1"));
        assert_eq!(node.kind.as_deref(), Some("doc"));
        assert_eq!(node.sort_order, 0);
        assert_eq!(node.is_dirty, Some(true));
        assert_eq!(ws.read_body("doc", "n1"), "<p id=\"n1-body\" class=\"ne-p\"><br></p>");

        let (title, parent, trashed, deleted_from, sort_order) = ws.note("n1");
        assert_eq!(title, "第一篇");
        assert_eq!(parent.as_deref(), Some("notebook-personal"));
        assert!(trashed.is_none());
        assert!(deleted_from.is_none());
        assert_eq!(sort_order, 0);

        // 同级末尾追加 = MAX+1
        let second = create_note(
            &mut ws.conn,
            &ws.root,
            &CreateNote {
                id: "n2",
                title: "第二篇",
                parent_id: Some("notebook-personal"),
                kind: "doc",
                sort_order: None,
            },
        )
        .unwrap();
        assert_eq!(second.sort_order, 1);
    }

    #[test]
    fn create_note_with_explicit_sort_shifts_siblings_in_both_tables() {
        let mut ws = TestWorkspace::new();
        for id in ["a", "b"] {
            create_note(
                &mut ws.conn,
                &ws.root,
                &CreateNote {
                    id,
                    title: id,
                    parent_id: Some("notebook-personal"),
                    kind: "doc",
                    sort_order: None,
                },
            )
            .unwrap();
        }
        let created = create_note(
            &mut ws.conn,
            &ws.root,
            &CreateNote {
                id: "c",
                title: "c",
                parent_id: Some("notebook-personal"),
                kind: "doc",
                sort_order: Some(0),
            },
        )
        .unwrap();
        assert_eq!(created.sort_order, 0);
        assert_eq!(
            ws.children(Some("notebook-personal")),
            vec![("c".to_string(), 0), ("a".to_string(), 1), ("b".to_string(), 2)]
        );
        // notes 表的 sort_order 与 tree_nodes 同步（两表同事务）
        assert_eq!(ws.note("a").4, 1);
        assert_eq!(ws.note("b").4, 2);
    }

    #[test]
    fn create_note_writes_kind_skeletons() {
        let mut ws = TestWorkspace::new();
        for (index, kind) in ["usheet", "bitable", "board", "ink"].iter().enumerate() {
            let id = format!("kind-{index}");
            let node = create_note(
                &mut ws.conn,
                &ws.root,
                &CreateNote {
                    id: &id,
                    title: kind,
                    parent_id: Some("notebook-personal"),
                    kind,
                    sort_order: None,
                },
            )
            .unwrap();
            assert_eq!(node.kind.as_deref(), Some(*kind));
            assert!(ws.body_path(kind, &id).exists());
            let body = ws.read_body(kind, &id);
            let json: serde_json::Value = serde_json::from_str(&body).expect(kind);
            assert_eq!(json["kind"], *kind);
            let expected_version: i64 = if *kind == "ink" { 4 } else { 1 };
            assert_eq!(json["version"], expected_version);
        }

        let usheet: serde_json::Value = serde_json::from_str(&ws.read_body("usheet", "kind-0")).unwrap();
        assert_eq!(usheet["workbook"]["sheetOrder"][0], "s1");
        assert_eq!(usheet["workbook"]["sheets"]["s1"]["rowCount"], 35i64);
        assert_eq!(usheet["workbook"]["sheets"]["s1"]["columnCount"], 16i64);
        assert_eq!(usheet["workbook"]["sheets"]["s1"]["rowData"]["34"]["ia"], 1i64);

        let bitable: serde_json::Value = serde_json::from_str(&ws.read_body("bitable", "kind-1")).unwrap();
        assert_eq!(bitable["tables"][0]["fields"][0]["type"], "text");
        assert_eq!(bitable["activeTableId"], bitable["tables"][0]["id"]);
        assert_eq!(bitable["tables"][0]["views"][0]["type"], "grid");
    }

    #[test]
    fn create_note_rejects_bad_input() {
        let mut ws = TestWorkspace::new();
        let base_input = CreateNote {
            id: "n1",
            title: "x",
            parent_id: Some("notebook-personal"),
            kind: "doc",
            sort_order: None,
        };
        // 路径段非法
        assert!(matches!(
            create_note(&mut ws.conn, &ws.root, &CreateNote { id: "../escape", ..clone_input(&base_input) }),
            Err(WriteError::InvalidId(_))
        ));
        // 未知 kind（不做静默降级）
        assert!(matches!(
            create_note(&mut ws.conn, &ws.root, &CreateNote { kind: "sheet", ..clone_input(&base_input) }),
            Err(WriteError::InvalidInput(_))
        ));
        // 父节点不存在
        assert!(matches!(
            create_note(&mut ws.conn, &ws.root, &CreateNote { parent_id: Some("missing"), ..clone_input(&base_input) }),
            Err(WriteError::NotFound(_))
        ));
        // 已存在
        create_note(&mut ws.conn, &ws.root, &base_input).unwrap();
        assert!(matches!(
            create_note(&mut ws.conn, &ws.root, &base_input),
            Err(WriteError::InvalidInput(_))
        ));
        // 墓碑 id 不能复用（彻底删除是永久语义）
        ws.conn
            .execute(
                "INSERT INTO deleted_notes(id,title,parent_id,sort_order,updated_at,deleted_at,purged_at,node_type) \
                 VALUES('gone','gone',NULL,0,?1,?1,?1,'note')",
                params![now_iso()],
            )
            .unwrap();
        assert!(matches!(
            create_note(&mut ws.conn, &ws.root, &CreateNote { id: "gone", ..clone_input(&base_input) }),
            Err(WriteError::InvalidInput(_))
        ));
    }

    fn clone_input<'a>(input: &CreateNote<'a>) -> CreateNote<'a> {
        input.clone()
    }

    #[test]
    fn create_note_into_diary_space_is_refused() {
        let mut ws = TestWorkspace::new();
        ws.add_folder("notebook-diary", None, "notebook", "日记");
        ws.set_diary("notebook-diary");
        ws.add_folder("year-2026", Some("notebook-diary"), "group", "2026");
        assert!(matches!(
            create_note(
                &mut ws.conn,
                &ws.root,
                &CreateNote {
                    id: "diary-note",
                    title: "2026-01-01",
                    parent_id: Some("year-2026"),
                    kind: "doc",
                    sort_order: None,
                }
            ),
            Err(WriteError::InvalidInput(_))
        ));
    }

    #[test]
    fn create_note_without_parent_uses_fixed_fallback_notebook() {
        let mut ws = TestWorkspace::new();
        // 没有任何可用普通笔记本 -> 惰性创建固定 id 的「未分类」
        soft_delete_tree_node(&mut ws.conn, "notebook-personal").unwrap();
        let node = create_note(
            &mut ws.conn,
            &ws.root,
            &CreateNote { id: "n1", title: "x", parent_id: None, kind: "doc", sort_order: None },
        )
        .unwrap();
        assert_eq!(node.parent_id.as_deref(), Some(FALLBACK_NOTEBOOK_ID));
        let title: String = ws
            .conn
            .query_row("SELECT title FROM tree_nodes WHERE id=?1", [FALLBACK_NOTEBOOK_ID], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(title, FALLBACK_NOTEBOOK_TITLE);
    }

    #[test]
    fn rename_updates_both_tables_and_refuses_gone_or_diary_content() {
        let mut ws = TestWorkspace::new();
        create_note(
            &mut ws.conn,
            &ws.root,
            &CreateNote {
                id: "n1",
                title: "旧标题",
                parent_id: Some("notebook-personal"),
                kind: "doc",
                sort_order: None,
            },
        )
        .unwrap();
        ws.add_folder("notebook-diary", None, "notebook", "日记");
        ws.set_diary("notebook-diary");
        ws.add_folder("diary-group", Some("notebook-diary"), "group", "2026");

        let renamed = rename_tree_node(&mut ws.conn, "n1", "  新标题 ").unwrap();
        assert_eq!(renamed.title, "新标题");
        assert_eq!(ws.note("n1").0, "新标题");
        let (is_dirty, title): (i64, String) = ws
            .conn
            .query_row("SELECT is_dirty,title FROM notes WHERE id='n1'", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(is_dirty, 1);
        assert_eq!(title, "新标题");

        // 空标题
        assert!(matches!(
            rename_tree_node(&mut ws.conn, "n1", "   "),
            Err(WriteError::InvalidInput(_))
        ));
        // 不存在的节点
        assert!(matches!(
            rename_tree_node(&mut ws.conn, "missing", "x"),
            Err(WriteError::NotFound(_))
        ));

        // 日记子树拒写；日记本本身允许（261113）
        assert!(rename_tree_node(&mut ws.conn, "notebook-diary", "我的日记").is_ok());
        assert!(matches!(
            rename_tree_node(&mut ws.conn, "diary-group", "改名"),
            Err(WriteError::InvalidInput(_))
        ));

        // 回收站拒写（U 入口 fail-closed）
        soft_delete_tree_node(&mut ws.conn, "n1").unwrap();
        assert!(matches!(
            rename_tree_node(&mut ws.conn, "n1", "x"),
            Err(WriteError::InvalidInput(_))
        ));
    }

    #[test]
    fn set_node_icon_validates_and_writes() {
        let mut ws = TestWorkspace::new();
        create_note(
            &mut ws.conn,
            &ws.root,
            &CreateNote {
                id: "n1",
                title: "n1",
                parent_id: Some("notebook-personal"),
                kind: "doc",
                sort_order: None,
            },
        )
        .unwrap();

        let node = set_node_icon(&mut ws.conn, "n1", Some("📝")).unwrap();
        assert_eq!(node.icon.as_deref(), Some("📝"));
        let stored: Option<String> = ws
            .conn
            .query_row("SELECT icon FROM tree_nodes WHERE id='n1'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored.as_deref(), Some("📝"));

        // UTF-16 长度 > 16 拒绝
        let long_icon = "x".repeat(17);
        assert!(matches!(
            set_node_icon(&mut ws.conn, "n1", Some(&long_icon)),
            Err(WriteError::InvalidInput(_))
        ));

        // 清除
        set_node_icon(&mut ws.conn, "n1", None).unwrap();
        let cleared: Option<String> = ws
            .conn
            .query_row("SELECT icon FROM tree_nodes WHERE id='n1'", [], |row| row.get(0))
            .unwrap();
        assert!(cleared.is_none());

        // 回收站拒写
        soft_delete_tree_node(&mut ws.conn, "n1").unwrap();
        assert!(matches!(
            set_node_icon(&mut ws.conn, "n1", Some("X")),
            Err(WriteError::InvalidInput(_))
        ));
    }

    #[test]
    fn move_reorders_target_siblings_in_both_tables() {
        let mut ws = TestWorkspace::new();
        ws.add_folder("group-a", Some("notebook-personal"), "group", "A");
        for id in ["n1", "n2", "n3"] {
            ws.add_note(id, "notebook-personal", id, "doc");
        }

        let moved = move_tree_node(&mut ws.conn, "n3", Some("group-a"), Some(0)).unwrap();
        assert_eq!(moved.parent_id.as_deref(), Some("group-a"));
        assert_eq!(moved.sort_order, 0);
        let (_, parent, _, _, sort_order) = ws.note("n3");
        assert_eq!(parent.as_deref(), Some("group-a"));
        assert_eq!(sort_order, 0);
        assert_eq!(ws.children(Some("group-a")), vec![("n3".to_string(), 0)]);

        // 末尾插入 -> 目标同级重写成 0..n
        move_tree_node(&mut ws.conn, "n2", Some("group-a"), None).unwrap();
        assert_eq!(
            ws.children(Some("group-a")),
            vec![("n3".to_string(), 0), ("n2".to_string(), 1)]
        );
        assert_eq!(ws.note("n2").4, 1);
        // 源父的同级只剩 group-a / n1
        assert_eq!(
            ws.children(Some("notebook-personal")),
            vec![("group-a".to_string(), 0), ("n1".to_string(), 1)]
        );
    }

    #[test]
    fn move_rejects_self_descendant_root_and_trash_target() {
        let mut ws = TestWorkspace::new();
        ws.add_folder("g1", Some("notebook-personal"), "group", "g1");
        ws.add_folder("g2", Some("g1"), "group", "g2");

        assert!(matches!(
            move_tree_node(&mut ws.conn, "g1", Some("g1"), None),
            Err(WriteError::InvalidInput(_))
        ));
        assert!(matches!(
            move_tree_node(&mut ws.conn, "g1", Some("g2"), None),
            Err(WriteError::InvalidInput(_))
        ));
        // note/group 必须位于目录节点下（根层非法）
        assert!(matches!(
            move_tree_node(&mut ws.conn, "g1", None, None),
            Err(WriteError::InvalidInput(_))
        ));
        // 回收站不能作父
        assert!(matches!(
            move_tree_node(&mut ws.conn, "g1", Some(TRASH_NOTEBOOK_ID), None),
            Err(WriteError::InvalidInput(_))
        ));
        // 笔记本只能位于根层
        assert!(matches!(
            move_tree_node(&mut ws.conn, "notebook-personal", Some("g1"), None),
            Err(WriteError::InvalidInput(_))
        ));
    }

    #[test]
    fn soft_delete_cascades_subtree_and_is_idempotent() {
        let mut ws = TestWorkspace::new();
        ws.add_folder("g1", Some("notebook-personal"), "group", "g1");
        ws.add_note("n1", "notebook-personal", "n1", "doc");
        ws.add_note("n2", "g1", "n2", "doc");
        ws.add_folder("g2", Some("g1"), "group", "g2");
        ws.add_note("n3", "g2", "n3", "usheet");

        let outcome = soft_delete_tree_node(&mut ws.conn, "g1").unwrap();
        assert!(!outcome.already_trashed);
        assert_eq!(outcome.root_id, "g1");
        assert!(outcome.note_ids.contains(&"n2".to_string()));
        assert!(outcome.note_ids.contains(&"n3".to_string()));
        assert!(!outcome.note_ids.contains(&"n1".to_string()));

        // 根：parent=回收站、trashed_at、deleted_from_parent_id=原父
        let (parent, trashed_at, deleted_from, _) = ws.node("g1");
        assert_eq!(parent.as_deref(), Some(TRASH_NOTEBOOK_ID));
        assert!(trashed_at.is_some());
        assert_eq!(deleted_from.as_deref(), Some("notebook-personal"));

        // 子树：父不变、标 trashed、dfp=原父（保留恢复路径）
        let (parent, trashed_at, deleted_from, _) = ws.node("n2");
        assert_eq!(parent.as_deref(), Some("g1"));
        assert!(trashed_at.is_some());
        assert_eq!(deleted_from.as_deref(), Some("g1"));
        let (_, trashed_at, deleted_from, _) = ws.node("n3");
        assert!(trashed_at.is_some());
        assert_eq!(deleted_from.as_deref(), Some("g2"));

        // notes 行同步 trashed_at
        assert!(ws.note("n2").2.is_some());
        assert!(ws.note("n3").2.is_some());
        assert!(ws.note("n1").2.is_none());

        // 文件保留（回收站不删正文）
        assert!(ws.body_path("doc", "n1").exists());
        assert!(ws.body_path("usheet", "n3").exists());

        // 幂等 1：子树节点重复删除不改 parent、不改 trashed_at
        let before = ws.node("n2");
        let again = soft_delete_tree_node(&mut ws.conn, "n2").unwrap();
        assert!(again.already_trashed);
        assert_eq!(ws.node("n2"), before);
        // 幂等 2：已在回收站的根重复删除
        assert!(soft_delete_tree_node(&mut ws.conn, "g1").unwrap().already_trashed);
        // 回收站笔记本本身不可删
        assert!(matches!(
            soft_delete_tree_node(&mut ws.conn, TRASH_NOTEBOOK_ID),
            Err(WriteError::InvalidInput(_))
        ));
    }

    #[test]
    fn restore_returns_subtree_to_original_parent() {
        let mut ws = TestWorkspace::new();
        ws.add_folder("g1", Some("notebook-personal"), "group", "g1");
        ws.add_note("n2", "g1", "n2", "doc");
        ws.add_folder("g2", Some("g1"), "group", "g2");
        ws.add_note("n3", "g2", "n3", "doc");

        soft_delete_tree_node(&mut ws.conn, "g1").unwrap();
        let restored = restore_trash_node(&mut ws.conn, "g1").unwrap();
        assert_eq!(restored.parent_id.as_deref(), Some("notebook-personal"));
        assert_eq!(restored.parent_title, "个人笔记");
        assert!(!restored.fell_back);

        let (parent, trashed_at, deleted_from, _) = ws.node("g1");
        assert_eq!(parent.as_deref(), Some("notebook-personal"));
        assert!(trashed_at.is_none());
        assert!(deleted_from.is_none());
        // 子树回到原父（扁平化子节点走 COALESCE(deleted_from_parent_id,parent_id)）
        assert_eq!(ws.node("n2").0.as_deref(), Some("g1"));
        assert!(ws.node("n2").1.is_none());
        assert_eq!(ws.node("n3").0.as_deref(), Some("g2"));
        assert!(ws.node("n3").1.is_none());
        // 恢复 = local-wins：restore_pending_at 必须写（根 + 子树）
        for id in ["g1", "n2", "n3"] {
            let pending: Option<String> = ws
                .conn
                .query_row("SELECT restore_pending_at FROM notes WHERE id=?1", [id], |row| row.get(0))
                .unwrap_or(None);
            let tree_pending: Option<String> = ws
                .conn
                .query_row("SELECT deleted_from_parent_id FROM tree_nodes WHERE id=?1", [id], |row| row.get(0))
                .unwrap();
            assert!(tree_pending.is_none(), "{id} deleted_from_parent_id must be cleared");
            if id != "g1" {
                assert!(pending.is_some(), "{id} restore_pending_at must be set");
            }
        }
        // 恢复后必须可再次改名（不再被回收站守卫拦住）
        assert!(rename_tree_node(&mut ws.conn, "n2", "改过").is_ok());
    }

    #[test]
    fn restore_falls_back_when_original_parent_is_unavailable() {
        let mut ws = TestWorkspace::new();
        ws.add_folder("g1", Some("notebook-personal"), "group", "g1");
        ws.add_note("n1", "g1", "n1", "doc");
        soft_delete_tree_node(&mut ws.conn, "n1").unwrap();
        // 原父也进回收站 -> 恢复只能回落到兜底笔记本，且必须如实回传 fellBack
        soft_delete_tree_node(&mut ws.conn, "g1").unwrap();
        let restored = restore_trash_node(&mut ws.conn, "n1").unwrap();
        assert!(restored.fell_back);
        assert_eq!(restored.parent_id.as_deref(), Some("notebook-personal"));
    }

    #[test]
    fn restore_refuses_diary_origin_when_month_group_is_gone() {
        let mut ws = TestWorkspace::new();
        ws.add_folder("notebook-diary", None, "notebook", "日记");
        ws.set_diary("notebook-diary");
        ws.add_folder("year-2026", Some("notebook-diary"), "group", "2026");
        ws.add_folder("month-01", Some("year-2026"), "group", "1月");
        ws.add_note("diary-note", "month-01", "2026-01-01", "doc");

        soft_delete_tree_node(&mut ws.conn, "diary-note").unwrap();
        soft_delete_tree_node(&mut ws.conn, "month-01").unwrap();
        // 原父（月分组）在回收站且来源是日记本 -> 第一版明确报错，不静默丢回知识库
        assert!(matches!(
            restore_trash_node(&mut ws.conn, "diary-note"),
            Err(WriteError::InvalidInput(_))
        ));
        // 日记本本身不可删除
        assert!(matches!(
            soft_delete_tree_node(&mut ws.conn, "notebook-diary"),
            Err(WriteError::InvalidInput(_))
        ));
    }

    #[test]
    fn purge_removes_rows_files_and_writes_tombstones() {
        let mut ws = TestWorkspace::new();
        ws.add_folder("g1", Some("notebook-personal"), "group", "g1");
        ws.add_note("n1", "g1", "n1", "doc");
        ws.add_note("n2", "g1", "n2", "usheet");
        fs::create_dir_all(ws.root.join("note-assets").join("n2")).unwrap();
        fs::write(ws.root.join("note-assets").join("n2").join("a.png"), b"x").unwrap();
        fs::create_dir_all(ws.root.join("history").join("n2")).unwrap();
        fs::write(ws.root.join("history").join("n2").join("snap.gz"), b"x").unwrap();

        soft_delete_tree_node(&mut ws.conn, "g1").unwrap();
        // 非回收站节点不能 purge
        assert!(matches!(
            purge_trash_node(&mut ws.conn, &ws.root, "notebook-personal"),
            Err(WriteError::NotFound(_))
        ));

        let outcome = purge_trash_node(&mut ws.conn, &ws.root, "g1").unwrap();
        assert_eq!(outcome.removed_nodes, 3);
        assert_eq!(outcome.tombstones, 3); // 1 folder + 2 notes
        assert!(outcome.removed_notes.contains(&"n1".to_string()));
        assert!(outcome.removed_notes.contains(&"n2".to_string()));
        assert!(outcome.failed_files.is_empty(), "{:?}", outcome.failed_files);

        // 行物理删除
        assert!(!row_exists(&ws.conn, "tree_nodes", "g1").unwrap());
        assert!(!row_exists(&ws.conn, "notes", "n1").unwrap());
        assert!(!row_exists(&ws.conn, "notes", "n2").unwrap());
        // 墓碑（purge 才是墓碑）：folder 与 note 两类都写
        let (node_type, purged_at): (String, Option<String>) = ws
            .conn
            .query_row("SELECT node_type,purged_at FROM deleted_notes WHERE id='g1'", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(node_type, "folder");
        assert!(purged_at.is_some());
        let note_tombstone: Option<String> = ws
            .conn
            .query_row("SELECT purged_at FROM deleted_notes WHERE id='n2'", [], |row| row.get(0))
            .unwrap();
        assert!(note_tombstone.is_some());
        // 文件清理：正文全候选路径 + 资产 + 历史
        assert!(!ws.body_path("doc", "n1").exists());
        assert!(!ws.body_path("usheet", "n2").exists());
        assert!(!ws.root.join("note-assets").join("n2").exists());
        assert!(!ws.root.join("history").join("n2").exists());

        // 回收站笔记本本身不可 purge
        assert!(matches!(
            purge_trash_node(&mut ws.conn, &ws.root, TRASH_NOTEBOOK_ID),
            Err(WriteError::InvalidInput(_))
        ));
    }

    #[test]

    #[test]
    fn reorders_siblings_and_rejects_diary_order() {
        let mut workspace = TestWorkspace::new();
        workspace.add_note("n1", "notebook-personal", "一", "doc");
        workspace.add_note("n2", "notebook-personal", "二", "doc");
        reorder_tree_nodes(&mut workspace.conn, Some("notebook-personal"), &["n2".to_string(), "n1".to_string()]).unwrap();
        let n2: i64 = workspace.conn.query_row("SELECT sort_order FROM tree_nodes WHERE id='n2'", [], |row| row.get(0)).unwrap();
        let n1: i64 = workspace.conn.query_row("SELECT sort_order FROM tree_nodes WHERE id='n1'", [], |row| row.get(0)).unwrap();
        assert_eq!((n2, n1), (0, 1));
        workspace.set_diary("notebook-personal");
        assert!(reorder_tree_nodes(&mut workspace.conn, None, &["notebook-personal".to_string()]).is_err());
    }

    fn store_write_plane_extension_round_trip() {
        let ws = TestWorkspace::new();
        let store = Store::open(&ws.data_root).unwrap();
        let node = {
            let mut plane = store.write_plane().unwrap();
            plane
                .create_note(&CreateNote {
                    id: "via-store",
                    title: "经 Store",
                    parent_id: Some("notebook-personal"),
                    kind: "doc",
                    sort_order: None,
                })
                .unwrap()
        };
        assert_eq!(node.id, "via-store");
        assert!(ws.body_path("doc", "via-store").exists());
        // Store 的快照能看到新文档
        let snapshot = store.bootstrap().unwrap();
        assert!(snapshot.notes.iter().any(|note| note.id == "via-store"));
        // 写命令经同一把锁
        {
            let mut plane = store.write_plane().unwrap();
            let renamed = plane.rename_tree_node("via-store", "改过").unwrap();
            assert_eq!(renamed.title, "改过");
            plane.soft_delete_tree_node("via-store").unwrap();
        }
        assert!(store.list_trash().unwrap().iter().any(|item| item.id == "via-store"));
        {
            let mut plane = store.write_plane().unwrap();
            plane.restore_trash_node("via-store").unwrap();
        }
        assert!(!store.list_trash().unwrap().iter().any(|item| item.id == "via-store"));
    }

    #[test]
    fn create_folder_supports_notebook_and_group() {
        let mut ws = TestWorkspace::new();
        let notebook = create_folder(
            &mut ws.conn,
            &CreateFolder {
                id: "notebook-new",
                title: "新笔记本",
                parent_id: None,
                node_type: "notebook",
                space: None,
                sort_order: None,
            },
        )
        .unwrap();
        assert_eq!(notebook.node_type, "notebook");
        assert_eq!(notebook.parent_id, None);

        let group = create_folder(
            &mut ws.conn,
            &CreateFolder {
                id: "group-new",
                title: "新分组",
                parent_id: Some("notebook-new"),
                node_type: "group",
                space: None,
                sort_order: None,
            },
        )
        .unwrap();
        assert_eq!(group.parent_id.as_deref(), Some("notebook-new"));

        let bad = create_folder(
            &mut ws.conn,
            &CreateFolder {
                id: "bad-notebook",
                title: "坏笔记本",
                parent_id: Some("notebook-new"),
                node_type: "notebook",
                space: None,
                sort_order: None,
            },
        );
        assert!(bad.is_err());
    }

    #[test]
    fn create_diary_note_writes_body_and_can_be_read() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        let mut plane = store.write_plane().unwrap();
        plane.create_folder(&CreateFolder { id: "diary-nb", title: "日记", parent_id: None, node_type: "notebook", space: Some(DIARY_FOLDER_SPACE), sort_order: None }).unwrap();
        plane.create_folder(&CreateFolder { id: "year", title: "2026", parent_id: Some("diary-nb"), node_type: "group", space: None, sort_order: None }).unwrap();
        plane.create_folder(&CreateFolder { id: "month", title: "2026-12", parent_id: Some("year"), node_type: "group", space: None, sort_order: None }).unwrap();
        plane.create_diary_note("diary-note", "2026-12-12", "month").unwrap();
        drop(plane);
        let conn = store.lock().unwrap();
        let title: String = conn.query_row("SELECT title FROM notes WHERE id='diary-note'", [], |row| row.get(0)).unwrap();
        assert_eq!(title, "2026-12-12");
        drop(conn);
        let body = std::fs::read_to_string(note_body_path(store.workspace_root(), "doc", "diary-note")).unwrap();
        assert_eq!(body, "<p></p>");
    }

}
