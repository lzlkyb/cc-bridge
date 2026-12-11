use plist::Value;
use std::{io::ErrorKind, path::Path};

/// Repair an enabled LaunchAgent when its registered executable was moved.
pub(super) fn reconcile(agent: &Path, label: &str, current: &Path) -> Result<bool, String> {
    // Resolve the link before replacement so a dotfile-managed plist keeps its link.
    let agent = match agent.canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
    };
    let mut plist = Value::from_file(&agent).map_err(|error| error.to_string())?;
    let entry = plist.as_dictionary_mut().ok_or("登录项配置格式无效")?;
    if entry.get("Label").and_then(Value::as_string) != Some(label)
        || entry.get("RunAtLoad").and_then(Value::as_boolean) != Some(true)
        || entry.contains_key("Program")
    {
        return Ok(false);
    }
    let target = entry
        .get_mut("ProgramArguments")
        .and_then(Value::as_array_mut)
        .and_then(|args| args.first_mut())
        .ok_or("登录项缺少启动程序")?;
    let previous = Path::new(target.as_string().ok_or("登录项启动路径无效")?);
    if !previous.is_absolute() {
        return Ok(false);
    }
    // A working registration belongs to the app's label, even when it launches another copy.
    if previous == current || previous.try_exists().map_err(|error| error.to_string())? {
        return Ok(true);
    }
    if previous.file_name() != current.file_name() {
        return Ok(false);
    }

    *target = Value::String(current.to_str().ok_or("当前应用路径不是有效文本")?.into());
    // Replace atomically so a failed update leaves the existing plist intact.
    let folder = agent.parent().ok_or("无法定位登录项目录")?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(folder).map_err(|error| error.to_string())?;
    plist
        .to_writer_xml(temporary.as_file_mut())
        .map_err(|error| error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temporary
        .persist(&agent)
        .map_err(|error| error.error.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    const LABEL: &str = "cc-bridge";

    fn fixture(agent: &Path, target: &Path, enabled: bool) {
        let mut entry = plist::Dictionary::new();
        entry.insert("Label".into(), Value::String(LABEL.into()));
        entry.insert("RunAtLoad".into(), Value::Boolean(enabled));
        entry.insert(
            "ProgramArguments".into(),
            Value::Array(vec![
                Value::String(target.to_str().unwrap().into()),
                Value::String("--flag".into()),
            ]),
        );
        Value::Dictionary(entry).to_file_xml(agent).unwrap();
    }

    #[test]
    fn moving_the_app_repairs_its_existing_login_item_and_preserves_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let agent = dir.path().join("cc-bridge.plist");
        let old = dir.path().join("Old.app/Contents/MacOS/cc-bridge");
        let current = dir.path().join("New & Moved.app/Contents/MacOS/cc-bridge");
        std::fs::create_dir_all(current.parent().unwrap()).unwrap();
        File::create(&current).unwrap();
        fixture(&agent, &old, true);
        assert!(reconcile(&agent, LABEL, &current).unwrap());
        let repaired = Value::from_file(&agent).unwrap();
        assert_eq!(
            repaired.as_dictionary().unwrap()["ProgramArguments"]
                .as_array()
                .unwrap(),
            &[
                Value::String(current.to_str().unwrap().into()),
                Value::String("--flag".into())
            ],
        );
        assert!(reconcile(&agent, LABEL, &current).unwrap());
    }

    #[test]
    fn absent_disabled_or_still_installed_items_are_not_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let agent = dir.path().join("cc-bridge.plist");
        let old = dir.path().join("cc-bridge");
        let current = dir.path().join("new/cc-bridge");
        assert!(!reconcile(&agent, LABEL, &current).unwrap());
        assert!(!agent.exists());
        fixture(&agent, &old, false);
        let disabled = std::fs::read(&agent).unwrap();
        assert!(!reconcile(&agent, LABEL, &current).unwrap());
        assert_eq!(std::fs::read(&agent).unwrap(), disabled);
        File::create(&old).unwrap();
        fixture(&agent, &old, true);
        let other_install = std::fs::read(&agent).unwrap();
        assert!(reconcile(&agent, LABEL, &current).unwrap());
        assert_eq!(std::fs::read(&agent).unwrap(), other_install);
    }

    #[cfg(unix)]
    #[test]
    fn repairs_a_symlinked_agent_without_replacing_the_link() {
        let dir = tempfile::tempdir().unwrap();
        let agent = dir.path().join("cc-bridge.plist");
        let managed = dir.path().join("managed.plist");
        let old = dir.path().join("old/cc-bridge");
        let current = dir.path().join("new/cc-bridge");
        fixture(&managed, &old, true);
        std::os::unix::fs::symlink(&managed, &agent).unwrap();
        assert!(reconcile(&agent, LABEL, &current).unwrap());
        assert_eq!(std::fs::read_link(&agent).unwrap(), managed);
        let repaired = Value::from_file(managed).unwrap();
        assert_eq!(
            repaired.as_dictionary().unwrap()["ProgramArguments"]
                .as_array()
                .unwrap()[0]
                .as_string(),
            current.to_str(),
        );
    }
}
