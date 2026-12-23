use std::path::Path;
use std::process::ExitCode;

use cc_bridge_relay::registry::{self, beijing};
use cc_bridge_relay::server::{Server, LIMITS};

const USAGE: &str = "用法：
  cc-bridge-relay serve   <域名> <登记文件> [监听地址，默认 127.0.0.1:8787]
  cc-bridge-relay list    <登记文件>
  cc-bridge-relay disable <登记文件> <电脑编号>
  cc-bridge-relay enable  <登记文件> <电脑编号>

域名填泛解析的那一段，例如 *.m.example.com 就填 m.example.com
停用后最多半分钟生效";

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args[..] {
        ["serve", domain, data] => serve(domain, data, "127.0.0.1:8787").await,
        ["serve", domain, data, listen] => serve(domain, data, listen).await,
        ["list", data] => list(data),
        ["disable", data, id] => set_disabled(data, id, true),
        ["enable", data, id] => set_disabled(data, id, false),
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
    Server::new(domain, data.into(), LIMITS)
        .serve(listener)
        .await;
    Ok(())
}

fn list(data: &str) -> Result<(), String> {
    let registry = registry::load(Path::new(data))?;
    let mb = |bytes: u64| bytes / 1_000_000;
    let day = |at: i64| beijing(at).format("%Y-%m-%d").to_string();
    println!(
        "{} 月：{} 台，合计 {} MB（上限 {} MB）",
        registry.month,
        registry.computers.len(),
        mb(registry.total_bytes),
        mb(LIMITS.total_bytes)
    );
    for (id, computer) in &registry.computers {
        println!(
            "{id}  登记 {}  最近使用 {}  本月 {} MB{}",
            day(computer.created),
            computer.last_seen.map_or("从未".into(), day),
            mb(computer.bytes),
            if computer.disabled { "  已停用" } else { "" }
        );
    }
    Ok(())
}

fn set_disabled(data: &str, id: &str, disabled: bool) -> Result<(), String> {
    registry::update(Path::new(data), |registry| {
        let computer = registry
            .computers
            .get_mut(id)
            .ok_or_else(|| format!("没有这台电脑：{id}"))?;
        computer.disabled = disabled;
        Ok(())
    })
}
