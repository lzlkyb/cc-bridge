import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const programFiles = process.env["ProgramFiles(x86)"] ?? process.env.ProgramFiles;
const vswhere = join(programFiles, "Microsoft Visual Studio", "Installer", "vswhere.exe");
const visualStudio = execFileSync(vswhere, [
  "-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
  "-property", "installationPath", "-utf8",
], { encoding: "utf8" }).trim();
if (!visualStudio) {
  throw new Error("The Windows installer needs the MSVC x86 build tools and Windows SDK.");
}

const output = fileURLToPath(new URL("../src-tauri/target/installer-skin/", import.meta.url));
mkdirSync(output, { recursive: true });
const vcvars = join(visualStudio, "VC", "Auxiliary", "Build", "vcvarsall.bat");
// Tauri uses an x86 NSIS stub for both x64 and ARM64 application payloads.
const command = `call "${vcvars}" x64_x86 >nul && cl /nologo /LD /MT /O2 /std:c++17 /W4 /WX /utf-8 "%CCB_INSTALLER_SKIN_SOURCE%" /link /OUT:ccb-installer-skin.dll user32.lib gdi32.lib comctl32.lib gdiplus.lib uxtheme.lib dwmapi.lib`;
const build = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
  cwd: output,
  env: {
    ...process.env,
    CCB_INSTALLER_SKIN_SOURCE: fileURLToPath(new URL("../src-tauri/installer-skin.cpp", import.meta.url)),
  },
  stdio: "inherit",
  windowsVerbatimArguments: true,
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
