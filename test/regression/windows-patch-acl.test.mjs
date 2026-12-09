import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WindowsFileAccess } from '../../server/integrations/ra-mcp/platform/windows-secure-files.mjs';

test('Windows patch preserves the original DACL and rejects a stale hash', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ra-windows-patch-'));
  const helper = new WindowsFileAccess(root);
  t.after(async () => {
    helper.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const file = 'sample.txt';
  const text = 'a needle line\n';
  const created = await helper.execute('create', file, text);
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  function acl(script) {
    return execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, RA_TEST_PATCH_FILE: path.join(root, file) }, encoding: 'utf8', timeout: 10000, windowsHide: true,
    }).trim();
  }
  const before = acl(`
    $ErrorActionPreference='Stop'
    $file=$env:RA_TEST_PATCH_FILE
    $acl=Get-Acl -LiteralPath $file
    $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($sid,'ReadAndExecute','Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $file -AclObject $acl
    (Get-Acl -LiteralPath $file).GetSecurityDescriptorSddlForm('Access')
  `);
  const patched = await helper.execute('patch', file, 'updated', created.sha256, { old_text: 'needle' });
  assert.notEqual(patched.sha256, created.sha256);
  assert.equal((await helper.execute('read', file)).text, 'a updated line\n');
  assert.equal(acl("(Get-Acl -LiteralPath $env:RA_TEST_PATCH_FILE).GetSecurityDescriptorSddlForm('Access')"), before);
  await assert.rejects(helper.execute('patch', file, 'extra', created.sha256, { old_text: 'updated' }),
    { message: 'expected_sha256_mismatch' });
  assert.equal((await helper.execute('read', file)).sha256, patched.sha256);
});
