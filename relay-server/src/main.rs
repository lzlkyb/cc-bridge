use std::path::PathBuf;
use std::process::ExitCode;

use cc_bridge_relay::server::{add_computer, Server};

const USAGE: &str = "用法：
  cc-bridge-relay serve <域名> <登记文件> [监听地址，默认 127.0.0.1:8787]
  cc-bridge-relay add   <域名> <登记文件> <电脑名字>

域名填泛解析的那一段，例如 *.m.example.com 就填 m.example.com";

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args[..] {
        ["serve", domain, data] => serve(domain, data, "127.0.0.1:8787").await,
        ["serve", domain, data, listen] => serve(domain, data, listen).await,
        ["add", domain, data, name] => add_computer(&PathBuf::from(data), domain, name)
            .map(|code| println!("连接码（只显示这一次）：\n{code}")),
        _ => Err(USAGE.to_string()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

async fn serve(domain: &str, data: &str, listen: &str) -> Result<(), String> {
    let listener = tokio::net::TcpListener::bind(listen)
        .await
        .map_err(|e| format!("监听不了 {listen}：{e}"))?;
    println!("中转已启动：{listen}，域名 *.{domain}");
    Server::new(domain, PathBuf::from(data))
        .serve(listener)
        .await;
    Ok(())
}
