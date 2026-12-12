use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

use rusqlite::{Connection, OpenFlags, OptionalExtension};

use crate::{
    assets_dir,
    contracts::{NoteDocument, NotePaths, NoteSummary, SyncStatus, TreeNode, WorkspaceSnapshot},
    hash_hex,
    paths::note_body_path,
    StoreError,
};

/// 移动端工作区 id：与现有移动端数据层一致（src/mobile/data/treeRepository.ts 的 workspaceId）。
pub const MOBILE_WORKSPACE_ID: &str = "mobile";
/// Capacitor Android 的 App 私有 files 根（正文/资产/小记都在它下面）。
pub const MOBILE_FILES_DIR: &str = "files";
/// Capacitor SQLite 的库目录（<app data>/databases）。
pub const MOBILE_DATABASES_DIR: &str = "databases";
/// Android 上 Capacitor SQLite 的实际落盘文件名 = 库名 + "SQLite.db"。
/// 见 docs/MOBILE-OPS.md「数据位置」与 PortablePackagePlugin.MOBILE_DB_FILE。
pub const MOBILE_DB_FILE: &str = "lakex-local-notes-mobileSQLite.db";
/// 文档里使用的库名简写（docs/STORAGE-LAYERS.md / docs/TAURI-MIGRATION.md）。
/// 两种名字都接受，优先真实文件名，兼容按简写命名的环境。
pub const MOBILE_DB_SHORT_NAME: &str = "lakex-local-notes-mobile";

/// 移动端只读数据面（第一切片）：直接打开现有 Capacitor Android 布局，不迁移、不写入。
///
/// 布局（data_dir = app data dir，Android 上 = /data/user/0/<pkg>）：
/// - DB   = data_dir/databases/lakex-local-notes-mobile[SQLite.db]
/// - 正文 = data_dir/files/notes/{id}.lake、usheets/…、bitables/…、boards/…、inks/…
/// - 资产 = data_dir/files/note-assets/{id}/{filename}
///
/// 契约面：bootstrap / list_tree_nodes / read_note / note_paths，返回
/// lakex_core::contracts 的 WorkspaceSnapshot / TreeNode / NoteDocument / NotePaths
/// （与桌面 Store 同 DTO，方便同一个 Tauri 适配层切换）。不依赖 Tauri/UI。
///
/// 移动 schema 差异（见 src/mobile/data/schema.ts）：
/// - notes.doc_kind 而不是桌面 notes.kind；
/// - 目录树是 folders（node_type = notebook/group），没有 tree_nodes 表；
/// - 文档行在 notes 里，note 也能作父节点（parent_id 可指向笔记）；
/// - 回收站 = notes/folders 的 trashed_at（移动端没有「回收站笔记本」这个容器；删笔记本/分组时
///   级联删除会给整棵子树写 trashed_at，恢复靠 deleted_from_parent_id，见 data/trashRepository.ts）。
///
/// 第一切片的能力与限制（明确写在这里，避免被当成完整语义）：
/// - 只返回活跃笔记/目录：trashed_at IS NULL、is_purged = 0、父节点在位（folders ∪ notes）；
/// - 不做桌面那套递归回收站 CTE：移动端级联删除会给整棵子树写 trashed_at（AGENTS §3#5），
///   这里只认直接父节点是否活跃；坏库中「中间父活跃但更上层已 trashed」的残留行可能可见；
/// - 回收站、历史、小记、标签、搜索、同步都不在本切片；read_note 按 id 读行（含回收站行）以支持
///   只读预览，但 bootstrap/list_tree_nodes 不返回它们；
/// - 不读 device_state 的 last_opened_note_id（移动端没有该键），恒为 None；
/// - 期望当前移动 schema（MOBILE_SCHEMA_VERSION = 13）：缺列的老库会报 SQLite 错误，不做运行时迁移。
pub struct MobileStore {
    data_dir: PathBuf,
    files_root: PathBuf,
    db_path: PathBuf,
    conn: Mutex<Connection>,
}

impl MobileStore {
    /// 打开现有移动数据目录（只读）。DB 缺失是硬错误；files/ 缺失不阻止打开（正文按缺失处理）。
    pub fn open(data_dir: &Path) -> Result<Self, StoreError> {
        let db_path = resolve_database_path(data_dir)?;
        let files_root = data_dir.join(MOBILE_FILES_DIR);
        let conn = open_read_only(&db_path)?;
        Ok(Self { data_dir: data_dir.to_path_buf(), files_root, db_path, conn: Mutex::new(conn) })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// 正文/资产根（files/）；资产 HTTP 服务应把它当 root（/{noteId}/{file} 会落到 note-assets/{id}/）。
    pub fn files_root(&self) -> &Path {
        &self.files_root
    }

    pub fn database_path(&self) -> &Path {
        &self.db_path
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>, StoreError> {
        self.conn.lock().map_err(|_| StoreError::Transaction("mobile database mutex poisoned".into()))
    }

    /// 启动快照：活跃笔记摘要（口径见类型注释）。排序与移动端列表一致：sort_order → title。
    pub fn bootstrap(&self) -> Result<WorkspaceSnapshot, StoreError> {
        let conn = self.conn()?;
        let notes = query_active_notes(&conn)?;
        Ok(WorkspaceSnapshot {
            workspace_id: MOBILE_WORKSPACE_ID.to_string(),
            workspace_name: "LakexLocalNotes 本地仓库".to_string(),
            notes,
            // 移动端没有 last_opened_note_id（桌面 device_state 键）；由 UI 自己恢复标签。
            last_opened_note_id: None,
            sync: SyncStatus {
                phase: "idle".to_string(),
                message: "本地只读".to_string(),
                last_synced_at: None,
                pending_changes: 0,
            },
        })
    }

    /// 活跃目录树节点：folders（notebook/group）+ notes（node_type = "note"，note_file_id = 自身 id）。
    /// note 行作为节点时 kind = doc_kind（doc/usheet/bitable/board/ink），目录节点 kind = None。
    pub fn list_tree_nodes(&self) -> Result<Vec<TreeNode>, StoreError> {
        let conn = self.conn()?;
        let mut nodes = query_active_folders(&conn)?;
        nodes.extend(query_active_note_nodes(&conn)?);
        // 与 SQLite「NULL 在前 + sort_order + title」同口径的确定性扁平顺序；父节点归组由 UI 负责。
        nodes.sort_by(|a, b| {
            a.parent_id
                .cmp(&b.parent_id)
                .then_with(|| a.sort_order.cmp(&b.sort_order))
                .then_with(|| a.title.cmp(&b.title))
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(nodes)
    }

    /// 按 id 读文档（保持桌面契约：正文缺失不抛错，返回 body_missing = true）。
    /// 与移动端 readNote 一致：不因 trashed_at 拒绝读取（回收站只读预览需要），也不改任何状态。
    pub fn read_note(&self, id: &str) -> Result<NoteDocument, StoreError> {
        if !is_safe_segment(id) {
            return Err(StoreError::InvalidId(id.to_string()));
        }
        let summary = {
            let conn = self.conn()?;
            query_note(&conn, id)?
        };
        let kind = summary.kind.clone().unwrap_or_else(|| "doc".to_string());
        let path = note_body_path(&self.files_root, &kind, id);
        match fs::read(&path) {
            Ok(bytes) => Ok(NoteDocument {
                summary,
                content: String::from_utf8_lossy(&bytes).to_string(),
                content_hash: Some(hash_hex(&bytes)),
                body_missing: None,
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(NoteDocument {
                summary,
                content: String::new(),
                content_hash: None,
                body_missing: Some(true),
            }),
            Err(error) => Err(StoreError::Io(error)),
        }
    }

    /// 正文/资产路径（files/ 下）。移动端按 id 查行（含回收站行）；桌面还要求 deleted_at IS NULL。
    pub fn note_paths(&self, id: &str) -> Result<NotePaths, StoreError> {
        if !is_safe_segment(id) {
            return Err(StoreError::InvalidId(id.to_string()));
        }
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT title, doc_kind FROM notes WHERE id = ?")?;
        let (title, doc_kind): (String, Option<String>) = stmt
            .query_row([id], |row| Ok((row.get("title")?, row.get("doc_kind")?)))
            .optional()?
            .ok_or_else(|| StoreError::NotFound(id.to_string()))?;
        let kind = normalize_note_kind(doc_kind.as_deref().unwrap_or(""));
        Ok(NotePaths {
            title,
            lake_path: note_body_path(&self.files_root, kind, id).to_string_lossy().to_string(),
            assets_dir: assets_dir(&self.files_root, id).to_string_lossy().to_string(),
        })
    }
}

/// 解析 DB 路径：优先 Android 上 Capacitor SQLite 的真实文件名，其次文档里的库名简写。
pub fn resolve_database_path(data_dir: &Path) -> Result<PathBuf, StoreError> {
    let db_dir = data_dir.join(MOBILE_DATABASES_DIR);
    let candidates = [db_dir.join(MOBILE_DB_FILE), db_dir.join(MOBILE_DB_SHORT_NAME)];
    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }
    Err(StoreError::Io(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        format!(
            "mobile database not found: {} (tried {})",
            candidates[0].display(),
            candidates[1].display()
        ),
    )))
}

/// 只读打开 + 连接级 query_only 闸。
///
/// 为什么不直接用 SQLITE_OPEN_READ_ONLY：WAL 库在 -shm 缺失/不可写时只读打开会失败
/// （SQLITE_READONLY_CANTINIT）。此时退回 READ_WRITE 打开只为让 SQLite 能读，紧接着执行
/// PRAGMA query_only = ON，让本连接拒绝一切写语句 —— 接口语义仍是只读，且只读接口不落盘。
fn open_read_only(path: &Path) -> Result<Connection, StoreError> {
    let readonly = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI;
    let conn = match Connection::open_with_flags(path, readonly) {
        Ok(conn) => conn,
        Err(_) => Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_URI,
        )?,
    };
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.pragma_update(None, "query_only", true)?;
    Ok(conn)
}

/// 移动端 kind 白名单（与 src/core/noteKind.ts normalizeNoteKind 同口径：非法/缺失回退 doc）。
fn normalize_note_kind(value: &str) -> &'static str {
    match value {
        "usheet" => "usheet",
        "bitable" => "bitable",
        "board" => "board",
        "ink" => "ink",
        _ => "doc",
    }
}

/// 与 src/core/storeUtils.ts isSafePathSegment 同口径：挡住路径分隔符、. / .. 与控制字符。
fn is_safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && !value.contains('/')
        && !value.contains('\\')
        && !value.chars().any(char::is_control)
}

/// 活跃笔记判据（bootstrap 与 list_tree_nodes 共用，避免两处漂移）：
/// 行未进回收站/未 purge，且父节点（folder 或 note）在位且活跃。
const ACTIVE_NOTE_PREDICATE: &str = r#"
    n.trashed_at IS NULL
    AND n.is_purged = 0
    AND n.deleted_at IS NULL
    AND EXISTS (
        SELECT 1 FROM folders p
         WHERE p.id = n.parent_id AND p.trashed_at IS NULL AND p.is_purged = 0
        UNION ALL
        SELECT 1 FROM notes pn
         WHERE pn.id = n.parent_id AND pn.trashed_at IS NULL AND pn.is_purged = 0
    )
"#;

fn query_active_notes(conn: &Connection) -> Result<Vec<NoteSummary>, StoreError> {
    let sql = format!(
        "SELECT n.id, n.title, n.parent_id, n.sort_order, n.updated_at, n.is_dirty, \
                n.is_conflict, n.is_locked, n.locked_at, n.cloud_deleted, n.is_purged, \
                n.trashed_at, n.doc_kind \
           FROM notes n WHERE {ACTIVE_NOTE_PREDICATE} \
          ORDER BY n.sort_order, n.title, n.id"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], row_to_summary)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(StoreError::from)
}

fn query_note(conn: &Connection, id: &str) -> Result<NoteSummary, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, title, parent_id, sort_order, updated_at, is_dirty, is_conflict, \
                is_locked, locked_at, cloud_deleted, is_purged, trashed_at, doc_kind \
           FROM notes WHERE id = ?",
    )?;
    stmt.query_row([id], row_to_summary)
        .optional()?
        .ok_or_else(|| StoreError::NotFound(id.to_string()))
}

fn row_to_summary(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteSummary> {
    let doc_kind: Option<String> = row.get("doc_kind")?;
    Ok(NoteSummary {
        id: row.get("id")?,
        title: row.get("title")?,
        parent_id: row.get("parent_id")?,
        sort_order: row.get("sort_order")?,
        updated_at: row.get("updated_at")?,
        is_purged: Some(row.get::<_, i64>("is_purged")? != 0),
        cloud_deleted: Some(row.get::<_, i64>("cloud_deleted")? != 0),
        is_dirty: Some(row.get::<_, i64>("is_dirty")? != 0),
        is_conflict: row.get::<_, i64>("is_conflict")? != 0,
        is_edit_locked: Some(row.get::<_, i64>("is_locked")? != 0),
        edit_locked_at: row.get("locked_at")?,
        kind: Some(normalize_note_kind(doc_kind.as_deref().unwrap_or("")).to_string()),
        trashed_at: row.get("trashed_at")?,
    })
}

fn query_active_folders(conn: &Connection) -> Result<Vec<TreeNode>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, parent_id, node_type, title, sort_order, updated_at, \
                is_purged, is_dirty, cloud_deleted, icon, space \
           FROM folders WHERE trashed_at IS NULL AND is_purged = 0",
    )?;
    let rows = stmt.query_map([], |row| {
        let space: Option<String> = row.get("space")?;
        Ok(TreeNode {
            id: row.get("id")?,
            workspace_id: MOBILE_WORKSPACE_ID.to_string(),
            parent_id: row.get("parent_id")?,
            node_type: row.get("node_type")?,
            title: row.get("title")?,
            note_file_id: None,
            sort_order: row.get("sort_order")?,
            // folders 没有 created_at（桌面 tree_nodes 才有）；与移动端 treeRepository 一样用 updated_at。
            created_at: row.get("updated_at")?,
            updated_at: row.get("updated_at")?,
            is_purged: Some(row.get::<_, i64>("is_purged")? != 0),
            is_dirty: Some(row.get::<_, i64>("is_dirty")? != 0),
            cloud_deleted: Some(row.get::<_, i64>("cloud_deleted")? != 0),
            // folders 没有 is_conflict 列（移动端目录不记冲突态；与 treeRepository 一样恒 false）。
            is_conflict: false,
            icon: row.get("icon")?,
            description: None,
            summary: None,
            kind: None,
            // 未知空间值一律当普通笔记本（core/diary.normalizeFolderSpace 同口径）。
            space: match space.as_deref() {
                Some("diary") => Some("diary".to_string()),
                _ => None,
            },
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(StoreError::from)
}

fn query_active_note_nodes(conn: &Connection) -> Result<Vec<TreeNode>, StoreError> {
    let sql = format!(
        "SELECT n.id, n.parent_id, n.title, n.sort_order, n.updated_at, \
                COALESCE(NULLIF(n.created_at, ''), n.updated_at) AS created_at, \
                n.icon, n.is_conflict, n.is_purged, n.is_dirty, n.cloud_deleted, n.doc_kind \
           FROM notes n WHERE {ACTIVE_NOTE_PREDICATE}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |row| {
        let doc_kind: Option<String> = row.get("doc_kind")?;
        Ok(TreeNode {
            id: row.get("id")?,
            workspace_id: MOBILE_WORKSPACE_ID.to_string(),
            parent_id: row.get("parent_id")?,
            node_type: "note".to_string(),
            title: row.get("title")?,
            // 与移动端 treeRepository.noteRowToTreeNode 一致：note 节点的 noteFileId = 自身 id。
            note_file_id: Some(row.get("id")?),
            sort_order: row.get("sort_order")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
            is_purged: Some(row.get::<_, i64>("is_purged")? != 0),
            is_dirty: Some(row.get::<_, i64>("is_dirty")? != 0),
            cloud_deleted: Some(row.get::<_, i64>("cloud_deleted")? != 0),
            is_conflict: row.get::<_, i64>("is_conflict")? != 0,
            icon: row.get("icon")?,
            description: None,
            summary: None,
            kind: Some(normalize_note_kind(doc_kind.as_deref().unwrap_or("")).to_string()),
            // notes 没有 space 列（空间标记只在 folders 上）。
            space: None,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(StoreError::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    const SCHEMA_SQL: &str = r#"
        CREATE TABLE notes (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          parent_id TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT '',
          content_hash TEXT,
          is_dirty INTEGER NOT NULL DEFAULT 0,
          is_purged INTEGER NOT NULL DEFAULT 0,
          is_conflict INTEGER NOT NULL DEFAULT 0,
          deleted_at TEXT,
          trashed_at TEXT,
          deleted_from_parent_id TEXT,
          restore_pending_at TEXT,
          is_locked INTEGER NOT NULL DEFAULT 0,
          locked_at TEXT,
          icon TEXT,
          doc_kind TEXT NOT NULL DEFAULT 'doc',
          text_cache TEXT,
          cloud_deleted INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE folders (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          parent_id TEXT,
          sort_order INTEGER NOT NULL,
          node_type TEXT NOT NULL,
          icon TEXT,
          updated_at TEXT NOT NULL,
          trashed_at TEXT,
          deleted_from_parent_id TEXT,
          is_dirty INTEGER NOT NULL DEFAULT 0,
          is_purged INTEGER NOT NULL DEFAULT 0,
          cloud_deleted INTEGER NOT NULL DEFAULT 0,
          space TEXT
        );
        CREATE TABLE device_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    "#;

    const SEED_SQL: &str = r#"
        INSERT INTO folders VALUES
          ('notebook-personal','个人笔记',NULL,0,'notebook',NULL,'2026-01-01T00:00:00.000Z',NULL,NULL,0,0,0,NULL),
          ('group-projects','项目','notebook-personal',0,'group',NULL,'2026-01-01T00:00:00.000Z',NULL,NULL,0,0,0,NULL),
          ('group-trashed','已删分组','notebook-personal',1,'group',NULL,'2026-01-01T00:00:00.000Z','2026-02-01T00:00:00.000Z',NULL,1,0,0,NULL),
          ('notebook-diary','日记',NULL,1,'notebook',NULL,'2026-01-01T00:00:00.000Z',NULL,NULL,0,0,0,'diary');
        INSERT INTO notes
          (id,title,parent_id,sort_order,updated_at,created_at,is_dirty,is_purged,is_conflict,
           deleted_at,trashed_at,is_locked,locked_at,icon,doc_kind,cloud_deleted)
        VALUES
          ('n1','笔记 1','group-projects',0,'2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z',1,0,0,NULL,NULL,0,NULL,'📄','doc',0),
          ('n-sub','子笔记','n1',0,'2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z',0,0,0,NULL,NULL,0,NULL,NULL,'doc',0),
          ('n-usheet','表格','group-projects',1,'2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z',0,0,0,NULL,NULL,0,NULL,NULL,'usheet',0),
          ('n-trashed','回收站里的文档','group-projects',2,'2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z',1,0,0,NULL,'2026-02-01T00:00:00.000Z',0,NULL,NULL,'doc',0),
          ('n-purged','已彻底删除','group-projects',3,'2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z',0,1,0,NULL,'2026-02-01T00:00:00.000Z',0,NULL,NULL,'doc',0),
          ('n-orphan','父节点不存在','missing-parent',4,'2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z',0,0,0,NULL,NULL,0,NULL,NULL,'doc',0),
          ('n-no-body','没有正文','group-projects',5,'2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z',0,0,0,NULL,NULL,0,NULL,NULL,'doc',0),
          ('n-diaried','2026-03-01','notebook-diary',0,'2026-03-01T00:00:00.000Z','2026-03-01T00:00:00.000Z',0,0,0,NULL,NULL,0,NULL,NULL,'doc',0);
    "#;

    const NOTE_BODY: &[u8] = b"<p>hello mobile</p>";

    fn write_database(path: &Path) {
        fs::create_dir_all(path.parent().expect("db parent")).unwrap();
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(SCHEMA_SQL).unwrap();
        conn.execute_batch(SEED_SQL).unwrap();
    }

    fn create_bodies(data_dir: &Path) {
        let files = data_dir.join(MOBILE_FILES_DIR);
        fs::create_dir_all(files.join("notes")).unwrap();
        fs::write(files.join("notes/n1.lake"), NOTE_BODY).unwrap();
        fs::create_dir_all(files.join("usheets")).unwrap();
        fs::write(files.join("usheets/n-usheet.usheet.json"), "{\"sheets\":[]}").unwrap();
    }

    fn fixture() -> (tempfile::TempDir, MobileStore) {
        let temp = tempfile::tempdir().unwrap();
        write_database(&temp.path().join("databases").join(MOBILE_DB_FILE));
        create_bodies(temp.path());
        let store = MobileStore::open(temp.path()).unwrap();
        (temp, store)
    }

    fn ids<T: AsRef<str>>(values: &[T]) -> Vec<String> {
        values.iter().map(|value| value.as_ref().to_string()).collect()
    }

    #[test]
    fn bootstrap_lists_only_active_notes_with_parent_in_place() {
        let (_temp, store) = fixture();
        let snapshot = store.bootstrap().unwrap();
        assert_eq!(snapshot.workspace_id, MOBILE_WORKSPACE_ID);
        assert_eq!(snapshot.last_opened_note_id, None);
        let mut note_ids: Vec<String> = snapshot.notes.iter().map(|note| note.id.clone()).collect();
        note_ids.sort();
        // 回收站 / purge / 父节点不存在 的笔记都不进启动快照；文档作父节点的子笔记照常出现。
        assert_eq!(
            note_ids,
            ids(&["n-diaried", "n-no-body", "n-sub", "n-usheet", "n1"])
        );

        let n1 = snapshot.notes.iter().find(|note| note.id == "n1").expect("n1");
        assert_eq!(n1.parent_id.as_deref(), Some("group-projects"));
        assert_eq!(n1.kind.as_deref(), Some("doc"));
        assert_eq!(n1.is_purged, Some(false));
        assert_eq!(n1.cloud_deleted, Some(false));
        assert_eq!(n1.is_dirty, Some(true));
        assert!(!n1.is_conflict);
        assert_eq!(n1.trashed_at, None);

        let usheet = snapshot.notes.iter().find(|note| note.id == "n-usheet").expect("usheet");
        assert_eq!(usheet.kind.as_deref(), Some("usheet"));

        assert!(!note_ids.iter().any(|id| id == "n-trashed" || id == "n-purged" || id == "n-orphan"));
    }

    #[test]
    fn list_tree_nodes_merges_folders_and_notes() {
        let (_temp, store) = fixture();
        let nodes = store.list_tree_nodes().unwrap();
        let mut node_ids: Vec<String> = nodes.iter().map(|node| node.id.clone()).collect();
        node_ids.sort();
        assert_eq!(
            node_ids,
            ids(&["group-projects", "n-diaried", "n-no-body", "n-sub", "n-usheet", "n1", "notebook-diary", "notebook-personal"])
        );
        assert!(!node_ids.iter().any(|id| id == "group-trashed"));

        let notebook = nodes.iter().find(|node| node.id == "notebook-personal").expect("notebook");
        assert_eq!(notebook.node_type, "notebook");
        assert_eq!(notebook.note_file_id, None);
        assert_eq!(notebook.kind, None);
        assert_eq!(notebook.workspace_id, MOBILE_WORKSPACE_ID);

        let note = nodes.iter().find(|node| node.id == "n1").expect("n1");
        assert_eq!(note.node_type, "note");
        assert_eq!(note.note_file_id.as_deref(), Some("n1"));
        assert_eq!(note.kind.as_deref(), Some("doc"));
        assert_eq!(note.parent_id.as_deref(), Some("group-projects"));
        assert_eq!(note.icon.as_deref(), Some("📄"));
        // 文档作父节点：子笔记的 parent 是另一个 note，节点仍然出现。
        let child = nodes.iter().find(|node| node.id == "n-sub").expect("n-sub");
        assert_eq!(child.parent_id.as_deref(), Some("n1"));

        let diary = nodes.iter().find(|node| node.id == "notebook-diary").expect("diary notebook");
        assert_eq!(diary.space.as_deref(), Some("diary"));

        // 分组在前、根 notebook 相对顺序稳定（parent_id NULL 在前，再按 sort_order）。
        assert_eq!(nodes[0].parent_id, None);
    }

    #[test]
    fn read_note_and_note_paths_use_files_root() {
        let (_temp, store) = fixture();
        let note = store.read_note("n1").unwrap();
        assert_eq!(note.content, String::from_utf8_lossy(NOTE_BODY));
        assert_eq!(note.content_hash.as_deref(), Some(hash_hex(NOTE_BODY).as_str()));
        assert_eq!(note.body_missing, None);
        assert_eq!(note.summary.title, "笔记 1");

        let files = store.files_root().to_path_buf();
        let paths = store.note_paths("n1").unwrap();
        assert_eq!(paths.title, "笔记 1");
        assert_eq!(paths.lake_path, files.join("notes").join("n1.lake").to_string_lossy());
        assert_eq!(paths.assets_dir, files.join("note-assets").join("n1").to_string_lossy());

        let usheet = store.note_paths("n-usheet").unwrap();
        assert_eq!(usheet.lake_path, files.join("usheets").join("n-usheet.usheet.json").to_string_lossy());
        let usheet_body = store.read_note("n-usheet").unwrap();
        assert_eq!(usheet_body.content, "{\"sheets\":[]}");

        // 回收站行仍可按 id 只读（移动端 readNote 同口径），摘要带 trashed_at。
        let trashed = store.read_note("n-trashed").unwrap();
        assert_eq!(trashed.content, "");
        assert_eq!(trashed.body_missing, Some(true));
        assert_eq!(trashed.summary.trashed_at.as_deref(), Some("2026-02-01T00:00:00.000Z"));
    }

    #[test]
    fn missing_body_is_reported_not_thrown() {
        let (_temp, store) = fixture();
        let note = store.read_note("n-no-body").unwrap();
        assert_eq!(note.content, "");
        assert_eq!(note.content_hash, None);
        assert_eq!(note.body_missing, Some(true));
    }

    #[test]
    fn database_path_accepts_capacitor_short_name() {
        let temp = tempfile::tempdir().unwrap();
        write_database(&temp.path().join("databases").join(MOBILE_DB_SHORT_NAME));
        create_bodies(temp.path());
        let store = MobileStore::open(temp.path()).unwrap();
        assert_eq!(store.database_path(), temp.path().join("databases").join(MOBILE_DB_SHORT_NAME));
        assert_eq!(store.bootstrap().unwrap().notes.len(), 5);
    }

    #[test]
    fn missing_database_is_an_error() {
        let temp = tempfile::tempdir().unwrap();
        let error = MobileStore::open(temp.path()).err().expect("missing database");
        assert!(error.to_string().contains("mobile database not found"), "{error}");
        assert!(error.to_string().contains(MOBILE_DB_FILE), "{error}");
    }

    #[test]
    fn connection_is_query_only() {
        let (_temp, store) = fixture();
        let conn = store.conn().unwrap();
        let write = conn.execute("UPDATE notes SET title='hacked' WHERE id='n1'", []);
        assert!(write.is_err(), "read-only store must reject writes: {write:?}");
        let title: String = conn.query_row("SELECT title FROM notes WHERE id='n1'", [], |row| row.get(0)).unwrap();
        assert_eq!(title, "笔记 1");
    }

    #[test]
    fn opens_wal_database_with_hot_journal() {
        // 真机布局是 WAL（NativeSqliteDb 一连接就 PRAGMA journal_mode=WAL）。App 被杀时
        // -wal 可能是热的、且没有 -shm：SQLITE_OPEN_READ_ONLY 会失败，必须走 READ_WRITE 回退
        // 才能读到 WAL 里的最新行；query_only 仍然拒绝写语句。
        let source = tempfile::tempdir().unwrap();
        let source_db = source.path().join("databases").join(MOBILE_DB_FILE);
        fs::create_dir_all(source_db.parent().unwrap()).unwrap();
        {
            let conn = Connection::open(&source_db).unwrap();
            let mode: String = conn
                .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
                .unwrap();
            assert_eq!(mode, "wal");
            conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
            conn.execute_batch(SCHEMA_SQL).unwrap();
            conn.execute_batch(SEED_SQL).unwrap();
            // 模拟 App 没机会 checkpoint/关库：不关连接，-wal 保留热内容。
            std::mem::forget(conn);
        }
        let source_wal = PathBuf::from(format!("{}-wal", source_db.display()));
        assert!(source_wal.is_file(), "expected a hot WAL at {}", source_wal.display());

        let target = tempfile::tempdir().unwrap();
        let target_db = target.path().join("databases").join(MOBILE_DB_FILE);
        fs::create_dir_all(target_db.parent().unwrap()).unwrap();
        fs::copy(&source_db, &target_db).unwrap();
        fs::copy(&source_wal, format!("{}-wal", target_db.display())).unwrap();
        create_bodies(target.path());

        let store = MobileStore::open(target.path()).unwrap();
        assert_eq!(store.bootstrap().unwrap().notes.len(), 5);
        assert_eq!(store.read_note("n1").unwrap().content, String::from_utf8_lossy(NOTE_BODY));
    }

    #[test]
    fn rejects_unsafe_note_ids() {
        let (_temp, store) = fixture();
        for id in ["", ".", "..", "../etc/passwd", "a/b", "a\\b", "bad\0id"] {
            assert!(matches!(store.read_note(id), Err(StoreError::InvalidId(_))), "{id:?}");
            assert!(matches!(store.note_paths(id), Err(StoreError::InvalidId(_))), "{id:?}");
        }
    }
}
