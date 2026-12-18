import { invoke as baseInvoke, listen as baseListen, resetCheck, getCheckStatus } from '../quick-connect/linkage/ProductionBackend';
import { previewConnections } from '../quick-connect/mock';
import { getTerminal } from '../../lib/terminalRegistry';
import { version } from '../../../package.json';

resetCheck('waiting');
Object.assign(getCheckStatus(), { version, platform: 'macos', deviceName: 'MacBook Pro', allowedRoots: ['/Users/demo/Projects'], backupDirAbs: '/Users/demo/Library/Application Support/cc-bridge/backups' });
previewConnections[1].keyPath = '/Users/demo/.ssh/id_ed25519';
let sequence = 0;
const input = new Map<string, string>();
export { previewConnections };
// All IPC stays inside this fixture. No command reaches a native window or SSH host.
export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (command === 'ssh_connect') return `mac-preview-${++sequence}` as T;
  if (command === 'ssh_input') {
    const id = String(args?.sessionId ?? '');
    const term = getTerminal(id);
    for (const char of String(args?.data ?? '')) {
      if (char === '\r') {
        const line = input.get(id) ?? '';
        const result = line === 'pwd' ? '/home/ubuntu/projects/orders' : line === 'whoami' ? 'ubuntu' : line === 'help' ? '可输入 pwd / whoami / clear。其他命令只显示预览提示。' : line ? '本地设计预览，未执行远程命令。' : '';
        if (line === 'clear') term?.clear();
        term?.write(`\r\n${result ? result + '\r\n' : ''}\x1b[32mubuntu@cloud\x1b[0m:\x1b[34m~/projects/orders\x1b[0m$ `);
        input.set(id, '');
      } else if (char === '\x7f') {
        if (input.get(id)) { input.set(id, input.get(id)!.slice(0, -1)); term?.write('\b \b'); }
      } else if (char >= ' ' && char !== '\x7f') { input.set(id, (input.get(id) ?? '') + char); term?.write(char); }
    }
    return undefined as T;
  }
  if (command === 'start_mcp_server' || command === 'stop_mcp_server') {
    await new Promise(resolve => setTimeout(resolve, 350));
    getCheckStatus().running = command === 'start_mcp_server';
    return undefined as T;
  }
  if (['ssh_resize', 'ssh_disconnect', 'ssh_output_attach', 'ssh_output_detach', 'ssh_set_agent_events_enabled'].includes(command)) return undefined as T;
  return baseInvoke<T>(command, args);
}
export const invokeOrToast = invoke;
export const listen = baseListen;
