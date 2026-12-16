use arboard::{Clipboard, Error, ImageData};
use std::{path::PathBuf, sync::Arc};
use tauri::{image::Image, Manager, ResourceId, State, Webview};

use super::ssh_cmds::{fetch_link, resolve_link_secrets};
use crate::state::AppState;

enum Content {
    Files(Vec<PathBuf>),
    Text(String),
    Image(ImageData<'static>),
    Empty,
}

#[derive(serde::Serialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum TerminalClipboard {
    Files(Vec<PathBuf>),
    Text(String),
    Image(ResourceId),
    Empty,
}

fn optional<T>(value: Result<T, Error>) -> Result<Option<T>, Error> {
    match value {
        Ok(value) => Ok(Some(value)),
        Err(Error::ContentNotAvailable) => Ok(None),
        Err(error) => Err(error),
    }
}

fn read_content(clipboard: &mut Clipboard, image_only: bool) -> Result<Content, Error> {
    if !image_only {
        // Explorer may expose several formats for a file. Preserve the original file in that case.
        if let Some(files) =
            optional(clipboard.get().file_list())?.filter(|files| !files.is_empty())
        {
            return Ok(Content::Files(files));
        }
        if let Some(text) = optional(clipboard.get_text())?.filter(|text| !text.is_empty()) {
            return Ok(Content::Text(text));
        }
    }
    Ok(optional(clipboard.get_image())?.map_or(Content::Empty, Content::Image))
}

#[tauri::command]
pub async fn read_terminal_clipboard(
    webview: Webview,
    image_only: bool,
) -> Result<TerminalClipboard, String> {
    let content =
        tokio::task::spawn_blocking(move || read_content(&mut Clipboard::new()?, image_only))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())?;

    Ok(match content {
        Content::Files(files) => TerminalClipboard::Files(files),
        Content::Text(text) => TerminalClipboard::Text(text),
        Content::Image(image) => {
            // Match the clipboard plugin's resource protocol so RGBA stays out of the JSON reply.
            let image = Image::new_owned(
                image.bytes.into_owned(),
                image.width as u32,
                image.height as u32,
            );
            TerminalClipboard::Image(webview.resources_table().add(image))
        }
        Content::Empty => TerminalClipboard::Empty,
    })
}

/// The SFTP login directory can differ from the PTY's cwd. Resolve it before building a paste path.
#[tauri::command]
pub async fn ssh_clipboard_upload_home(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
) -> Result<String, String> {
    if !state.config.read().await.ssh_enabled {
        return Err("SSH 终端未启用".into());
    }
    let link = fetch_link(&state, &connection_id).await?;
    let creds = resolve_link_secrets(&link, &state.data_dir)?;
    let home = super::ssh_russh_cmds::run_on_session(
        &state,
        &link,
        creds,
        "clipboard_home",
        |session| async move {
            let home = session
                .sftp
                .canonicalize(".")
                .await
                .map_err(super::ssh_russh_cmds::RusshError::from)?;
            Ok::<_, super::ssh_russh_cmds::RusshError>(home.to_string())
        },
    )
    .await
    .map_err(|error| error.into_message())?;
    if !home.starts_with('/') {
        return Err("服务器未返回登录目录的绝对路径".into());
    }
    Ok(home)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_unavailable_format_falls_through() {
        assert_eq!(
            optional::<String>(Err(Error::ContentNotAvailable)).unwrap(),
            None
        );
        assert!(matches!(
            optional::<String>(Err(Error::ClipboardOccupied)),
            Err(Error::ClipboardOccupied)
        ));
        assert!(matches!(
            optional::<String>(Err(Error::ConversionFailure)),
            Err(Error::ConversionFailure)
        ));
    }

    #[test]
    fn serializes_explorer_paths_without_changing_unicode_or_spaces() {
        let path = r"C:\Users\Test\报告 1.pdf";
        assert_eq!(
            serde_json::to_value(TerminalClipboard::Files(vec![PathBuf::from(path)])).unwrap(),
            serde_json::json!({ "type": "files", "value": [path] })
        );
    }
}
