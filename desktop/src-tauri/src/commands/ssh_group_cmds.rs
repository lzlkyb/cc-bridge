use rusqlite::Connection;
use serde::Deserialize;
use std::sync::Arc;
use tauri::State;

use crate::config::{save_config_field, BridgeConfig, SshConnection};
use crate::state::AppState;

pub(super) fn normalize_group(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name == "未分组" || name.chars().any(char::is_control) {
        return Err("分组名称无效".into());
    }
    Ok(name)
}

pub(super) fn group_names(config: &BridgeConfig) -> Vec<String> {
    let mut groups = Vec::new();
    for name in config.ssh_groups.iter().chain(
        config
            .ssh_connections
            .iter()
            .map(|connection| &connection.group),
    ) {
        if !name.is_empty() && !groups.contains(name) {
            groups.push(name.clone());
        }
    }
    groups
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SshGroupChange {
    Create {
        name: String,
    },
    Rename {
        name: String,
        target: String,
    },
    Delete {
        name: String,
    },
    Move {
        id: String,
        target: String,
    },
    Reorder {
        name: String,
        anchor: String,
        position: GroupPosition,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GroupPosition {
    Before,
    After,
}

fn new_name(name: &str, names: &[String]) -> Result<String, String> {
    let name = normalize_group(name)?;
    if name.is_empty() {
        return Err("请输入分组名称".into());
    }
    if names.iter().any(|existing| existing == name) {
        return Err("已有同名分组".into());
    }
    Ok(name.to_owned())
}

fn group_index(name: &str, names: &[String]) -> Result<usize, String> {
    names
        .iter()
        .position(|group| group == name)
        .ok_or_else(|| "分组已不存在".to_owned())
}

fn change_groups(
    db: &Connection,
    config: &mut BridgeConfig,
    change: SshGroupChange,
) -> Result<(), String> {
    let mut groups = group_names(config);
    let mut connections = config.ssh_connections.clone();
    match change {
        SshGroupChange::Reorder {
            name,
            anchor,
            position,
        } => {
            return reorder_groups(db, config, groups, &name, &anchor, position);
        }
        SshGroupChange::Create { name } => groups.push(new_name(&name, &groups)?),
        SshGroupChange::Rename { name, target } => {
            let index = group_index(&name, &groups)?;
            if target.trim() == name {
                return Ok(());
            }
            let target = new_name(&target, &groups)?;
            for connection in connections
                .iter_mut()
                .filter(|connection| connection.group == name)
            {
                connection.group.clone_from(&target);
            }
            groups[index] = target;
        }
        SshGroupChange::Delete { name } => {
            let index = group_index(&name, &groups)?;
            groups.remove(index);
            for connection in connections
                .iter_mut()
                .filter(|connection| connection.group == name)
            {
                connection.group.clear();
            }
        }
        SshGroupChange::Move { id, target } => {
            if !target.is_empty() {
                group_index(&target, &groups)?;
            }
            let connection = connections
                .iter_mut()
                .find(|connection| connection.id == id)
                .ok_or_else(|| "连接已不存在".to_owned())?;
            connection.group = target;
        }
    }
    persist_groups(db, config, groups, connections)
}

fn reorder_groups(
    db: &Connection,
    config: &mut BridgeConfig,
    mut groups: Vec<String>,
    name: &str,
    anchor: &str,
    position: GroupPosition,
) -> Result<(), String> {
    let original = group_index(name, &groups)?;
    let anchor_index = group_index(anchor, &groups)?;
    if original == anchor_index {
        return Ok(());
    }
    // Resolve the anchor against the current order under the config lock so a stale
    // sidebar cannot overwrite additions and reorders made by another window.
    let anchor_after_removal = anchor_index - usize::from(original < anchor_index);
    let destination = anchor_after_removal + usize::from(matches!(position, GroupPosition::After));
    if original != destination {
        let name = groups.remove(original);
        groups.insert(destination, name);
        save_config_field(db, "ssh_groups", &serde_json::json!(groups))?;
        config.ssh_groups = groups;
    }
    Ok(())
}

pub(super) fn persist_groups(
    db: &Connection,
    config: &mut BridgeConfig,
    groups: Vec<String>,
    connections: Vec<SshConnection>,
) -> Result<(), String> {
    // Rename/delete touches both records. Publish the in-memory state only after SQLite commits.
    let tx = db
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    save_config_field(&tx, "ssh_connections", &serde_json::json!(connections))?;
    save_config_field(&tx, "ssh_groups", &serde_json::json!(groups))?;
    tx.commit().map_err(|error| error.to_string())?;
    config.ssh_connections = connections;
    config.ssh_groups = groups;
    Ok(())
}

/// 更新本机 SSH 分组及其成员，不改动连接的登录配置。
#[tauri::command]
pub async fn ssh_update_group(
    state: State<'_, Arc<AppState>>,
    change: SshGroupChange,
) -> Result<(), String> {
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    if !config.ssh_enabled {
        return Err("SSH 终端未启用".into());
    }
    change_groups(&db, &mut config, change)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_groups_persist_and_delete_moves_members_without_touching_connection() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .unwrap();
        let mut config = BridgeConfig::default();
        let legacy: SshConnection = serde_json::from_value(serde_json::json!({
            "id":"server", "host":"example.test", "encryptedPassword":"ciphertext"
        }))
        .unwrap();
        assert!(legacy.group.is_empty());
        config.ssh_connections.push(legacy);
        change_groups(
            &db,
            &mut config,
            SshGroupChange::Create {
                name: " 工作 ".into(),
            },
        )
        .unwrap();
        assert_eq!(
            crate::config::load_config(&db).unwrap().ssh_groups,
            ["工作"]
        );
        assert!(change_groups(
            &db,
            &mut config,
            SshGroupChange::Create {
                name: "工作".into()
            }
        )
        .is_err());
        change_groups(
            &db,
            &mut config,
            SshGroupChange::Move {
                id: "server".into(),
                target: "工作".into(),
            },
        )
        .unwrap();
        change_groups(
            &db,
            &mut config,
            SshGroupChange::Rename {
                name: "工作".into(),
                target: "生产".into(),
            },
        )
        .unwrap();
        let mut reloaded = crate::config::load_config(&db).unwrap();
        assert_eq!(reloaded.ssh_connections[0].group, "生产");
        assert_eq!(reloaded.ssh_groups, ["生产"]);
        change_groups(
            &db,
            &mut reloaded,
            SshGroupChange::Delete {
                name: "生产".into(),
            },
        )
        .unwrap();
        let reloaded = crate::config::load_config(&db).unwrap();
        assert!(reloaded.ssh_groups.is_empty());
        let connection = &reloaded.ssh_connections[0];
        assert!(connection.group.is_empty());
        assert_eq!(connection.host, "example.test");
        assert_eq!(connection.encrypted_password, "ciphertext");
    }
    #[test]
    fn ssh_group_order_persists_without_rewriting_connection_membership() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .unwrap();
        let mut config = BridgeConfig {
            ssh_groups: ["生产", "测试", "空组"].map(String::from).to_vec(),
            ssh_connections: vec![SshConnection {
                id: "host".into(),
                group: "生产".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        crate::config::save_full_config(&db, &config).unwrap();
        db.execute_batch(
            "CREATE TRIGGER keep_connections BEFORE INSERT ON config WHEN NEW.key = 'ssh_connections'
             BEGIN SELECT RAISE(FAIL, 'connection records must not be written by reorder'); END;"
        ).unwrap();
        let reorder = |name: &str, anchor: &str, position| SshGroupChange::Reorder {
            name: name.into(),
            anchor: anchor.into(),
            position,
        };
        change_groups(
            &db,
            &mut config,
            reorder("空组", "生产", GroupPosition::Before),
        )
        .unwrap();
        change_groups(
            &db,
            &mut config,
            reorder("生产", "测试", GroupPosition::After),
        )
        .unwrap();
        assert!(
            change_groups(&db, &mut config, reorder("生产", "", GroupPosition::Before)).is_err()
        );
        assert!(change_groups(
            &db,
            &mut config,
            reorder("测试", "已删除", GroupPosition::After)
        )
        .is_err());
        let reloaded = crate::config::load_config(&db).unwrap();
        assert_eq!(reloaded.ssh_groups, ["空组", "测试", "生产"]);
        assert_eq!(reloaded.ssh_connections[0].group, "生产");
    }

    #[test]
    fn ssh_group_order_keeps_last_saved_order_when_persistence_fails() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .unwrap();
        let mut config = BridgeConfig {
            ssh_groups: ["第一组", "第二组"].map(String::from).to_vec(),
            ..Default::default()
        };
        crate::config::save_full_config(&db, &config).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_reorder BEFORE INSERT ON config WHEN NEW.key = 'ssh_groups'
             BEGIN SELECT RAISE(FAIL, 'group write failed'); END;",
        )
        .unwrap();
        let change = SshGroupChange::Reorder {
            name: "第一组".into(),
            anchor: "第二组".into(),
            position: GroupPosition::After,
        };
        assert!(change_groups(&db, &mut config, change).is_err());
        assert_eq!(config.ssh_groups, ["第一组", "第二组"]);
        assert_eq!(
            crate::config::load_config(&db).unwrap().ssh_groups,
            config.ssh_groups
        );
    }
}
