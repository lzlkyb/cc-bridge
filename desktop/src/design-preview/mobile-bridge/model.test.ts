import { describe, expect, it } from 'vitest';
import { initialModel, reducer } from './model';
describe('mobile bridge interactive preview', () => {
  it('pairs only with a current, unexpired ticket', () => {
    const s = initialModel();
    expect(s.phone).toBe('confirm');
    expect(reducer(s,{type:'pair'}).paired).toBe(true);
    expect(reducer({...s,qrSeconds:0},{type:'pair'}).paired).toBe(false);
    const refreshed = reducer(s,{type:'refresh'});
    expect(reducer(refreshed,{type:'pair'}).paired).toBe(false);
    expect(reducer(reducer(refreshed,{type:'scan'}),{type:'pair'}).paired).toBe(true);
  });
  it('needs no email step and announces each new pairing once', () => {
    const scanned = reducer(initialModel(),{type:'scan'});
    expect(scanned.phone).toBe('confirm');
    const paired = reducer(scanned,{type:'pair'});
    expect(paired.phone).toBe('sessions');
    expect(paired.pairNotice).toBe(1);
    expect(paired.audit[0]).toContain('已配对');
    expect(paired.audit).toHaveLength(1);
    // The pairing code is single-use: a second submit is rejected and announced nowhere.
    const again = reducer(paired,{type:'pair'});
    expect(again.pairNotice).toBe(1);
    expect(again.audit).toHaveLength(1);
    expect(again.pairError).not.toBe('');
    expect(reducer({...initialModel(),qrSeconds:0},{type:'pair'}).pairNotice).toBe(0);
  });
  it('refreshing a QR preserves an already paired device and its permissions', () => {
    const s = initialModel('readonly');
    const next = reducer(s,{type:'refresh'});
    expect(next.paired).toBe(true);
    expect(next.devicePermission).toBe('read');
    expect(next.version).toBe(s.version+1);
    expect(next.entranceGeneration).toBe(s.entranceGeneration);
  });
  it('restarting replaces the entrance and asks the paired device to scan again', () => {
    const s = initialModel('connected');
    const stopped = reducer(s,{type:'stop'});
    expect(stopped.paired).toBe(true);
    expect(stopped.stale).toBe(false);
    const next = reducer(reducer(stopped,{type:'start'}),{type:'ready'});
    expect(next.entranceGeneration).toBe(s.entranceGeneration+1);
    expect(next.version).toBe(s.version+1);
    // The record stays visible, but its token lives on the old hostname.
    expect(next.paired).toBe(true);
    expect(next.stale).toBe(true);
    expect(reducer(next,{type:'scan'}).phone).toBe('confirm');
    expect(reducer(next,{type:'allow'})).toBe(next);
    expect(reducer(next,{type:'allowed'})).toBe(next);
    const repaired = reducer(reducer(next,{type:'scan'}),{type:'pair'});
    expect(repaired.stale).toBe(false);
    expect(repaired.phone).toBe('sessions');
    expect(repaired.audit[0]).toContain('已重新配对');
    // Scanning the same live entrance again needs no second confirmation.
    expect(reducer(repaired,{type:'scan'}).phone).toBe('sessions');
  });
  it('revokes immediately and does not complete an in-flight approval afterward', () => {
    const busy = reducer(initialModel('connected'),{type:'allow'});
    expect(busy.approval).toBe('approving');
    const revoked = reducer(busy,{type:'revoke'});
    expect(revoked.paired).toBe(false);
    expect(revoked.phone).toBe('revoked');
    expect(reducer(revoked,{type:'allowed'}).approval).toBe('pending');
  });
  it('does not submit approval when offline, read-only, unpaired, stale or already decided', () => {
    for (const s of [initialModel('offline'),initialModel('readonly'),initialModel('ready'),{...initialModel('connected'),approval:'denied' as const},{...initialModel('connected'),stale:true}]) {
      expect(reducer(s,{type:'allow'})).toBe(s);
      expect(reducer(s,{type:'deny'})).toBe(s);
    }
  });
  it('approves at most once and leaves an audit event', () => {
    const busy = reducer(initialModel('connected'),{type:'allow'});
    expect(reducer(busy,{type:'allow'})).toBe(busy);
    const done = reducer(busy,{type:'allowed'});
    expect(done.approval).toBe('allowed');
    expect(done.audit[0]).toContain('允许一次');
    expect(reducer(done,{type:'allowed'})).toBe(done);
  });
  it('changing the next-device permission cannot silently modify a paired device', () => {
    const next = reducer(initialModel('connected'),{type:'permission',value:'read'});
    expect(next.permission).toBe('read');
    expect(next.devicePermission).toBe('approve');
  });
  it('stopping preserves the device record but aborts approval and invalidates pending tickets', () => {
    const stopped=reducer(reducer(initialModel('connected'),{type:'allow'}),{type:'stop'});
    expect(stopped.paired).toBe(true);
    expect(stopped.stale).toBe(false);
    expect(stopped.qrSeconds).toBe(0);
    expect(stopped.approval).toBe('pending');
    expect(reducer(stopped,{type:'allowed'})).toBe(stopped);
    expect(reducer(reducer(stopped,{type:'start'}),{type:'ready'}).version).toBe(stopped.version+1);
  });
  it('works on the same network alone, and offers a direct switch only to a phone that arrived through the tunnel', () => {
    const lanOnly = initialModel('lanonly');
    expect(lanOnly.tunnel).toBe(false);
    expect(reducer(lanOnly,{type:'scan'}).origin).toBe('lan');
    expect(reducer(reducer(lanOnly,{type:'scan'}),{type:'pair'}).paired).toBe(true);
    const viaTunnel = reducer(reducer(initialModel(),{type:'scan'}),{type:'pair'});
    expect(viaTunnel.origin).toBe('tunnel');
    const direct = reducer(viaTunnel,{type:'handoff'});
    expect(direct.origin).toBe('lan');
    expect(direct.audit[0]).toContain('直连');
    // The long-lived token stays in browser storage: each origin keeps its own.
    expect(reducer(direct,{type:'handoff'})).toBe(direct);
    for (const blocked of [{...viaTunnel,lanEnabled:false},{...viaTunnel,tunnel:false},{...initialModel()},{...viaTunnel,stale:true}]) {
      expect(reducer(blocked,{type:'handoff'})).toBe(blocked);
    }
  });
  it('has no entrance to scan when there is no tunnel and same-network access is off', () => {
    const scanned = reducer({...initialModel('lanonly'),lanEnabled:false},{type:'scan'});
    const tried = reducer(scanned,{type:'pair'});
    expect(tried.paired).toBe(false);
    expect(tried.pairError).toContain('入口');
  });
  it('clears the firewall warning once the port is allowed', () => {
    const blocked = initialModel('firewall');
    expect(blocked.lanBlocked).toBe(true);
    expect(blocked.pairError).not.toBe('');
    const allowed = reducer(blocked,{type:'allow-port'});
    expect(allowed.lanBlocked).toBe(false);
    expect(allowed.pairError).toBe('');
  });
  it('keeps the external connection when a direct handoff fails', () => {
    const s = initialModel('handofffail');
    const failed = reducer(s,{type:'handoff'});
    expect(failed.origin).toBe('tunnel');
    expect(failed.paired).toBe(true);
    expect(failed.handoffError).toContain('当前仍使用外网连接');
    expect(failed.audit).toEqual(s.audit);
    const cleared = reducer(failed,{type:'dismiss-handoff'});
    expect(cleared.origin).toBe('tunnel');
    const unblocked = reducer(cleared,{type:'allow-port'});
    expect(reducer(unblocked,{type:'handoff'}).origin).toBe('lan');
  });
  it('only appends simulated records to a connected open conversation', () => {
    const s = initialModel('connected');
    expect(reducer(s,{type:'message'})).toBe(s);
    const conversation = reducer(s,{type:'open-session',index:0});
    expect(reducer(conversation,{type:'message'}).updates).toBe(1);
    for (const state of [{...conversation,link:'offline' as const},{...conversation,stale:true},{...conversation,paired:false}]) {
      expect(reducer(state,{type:'message'})).toBe(state);
    }
  });
  it('previews empty, loading and revoked states without changing the pairing flow', () => {
    expect(initialModel('empty').sessionFeed).toBe('empty');
    const loading = initialModel('loading');
    expect(loading.paired).toBe(true);
    expect(reducer(loading,{type:'sessions-ready'}).sessionFeed).toBe('ready');
    expect(initialModel('revoked').phone).toBe('revoked');
    expect(initialModel('revoked').paired).toBe(false);
    expect(initialModel('ready').phone).toBe('confirm');
  });
});
