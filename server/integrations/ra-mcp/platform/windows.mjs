import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../../chatgpt/auth.mjs';

const moveFile = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$move = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
Add-Type -Name McpFile -Namespace RemoteAgent -MemberDefinition @'
[DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
private static extern bool MoveFileExW(string source, string target, uint flags);
public static string Move(string source, string target, uint flags) {
    if (MoveFileExW(source, target, flags)) return "MCP_MOVE:OK";
    uint error = unchecked((uint)Marshal.GetLastWin32Error());
    return "MCP_MOVE:" + error.ToString(System.Globalization.CultureInfo.InvariantCulture);
}
'@
[Console]::Out.WriteLine([RemoteAgent.McpFile]::Move($move.source, $move.target, $move.flags))
`, 'utf16le').toString('base64');

// Validate raw Windows components before translating separators.
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\..*)?$/i;
const forbiddenName = /[<>:"|?*\x00-\x1f]/;

export function windowsMcpPath(input) {
  if (input === '.') return input; // Only directory listing accepts "." downstream.
  if (typeof input !== 'string' || !input || input.startsWith('/') || input.startsWith('\\')
      || input.includes('\0') || /%(?:2f|5c)/i.test(input)) throw fail('relative_path_required', 403);
  const parts = input.split(/[\\/]/);
  if (parts.some(part => !part || part === '.' || part === '..'
      || forbiddenName.test(part) || /[. ]$/.test(part) || deviceName.test(part)))
    throw fail('relative_path_required', 403);
  return parts.join('/');
}

export function publishWindowsMcpFile(source, target, creating) {
  // Same-directory move with WRITE_THROUGH. Do not request a copy across volumes.
  const flags = creating ? 0x8 : 0x9;
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', moveFile], {
    input: JSON.stringify({ source: path.toNamespacedPath(source), target: path.toNamespacedPath(target), flags }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  if (result.error && !result.pid && !result.signal && result.error.code !== 'ETIMEDOUT') throw result.error;
  // The process exit code and the native move result are independent.
  const confirmation = !result.error && !result.signal && result.status === 0 &&
    /^MCP_MOVE:(OK|[1-9]\d*)\r?\n?$/.exec(result.stdout)?.[1];
  if (confirmation === 'OK') return;
  if (!confirmation)
    throw Object.assign(fail('write_outcome_unknown', 502), { outcomeUnknown: true });
  const win32Code = Number(confirmation);
  const error = win32Code === 80 || win32Code === 183 ? fail('file_already_exists', 409)
    : win32Code === 5 ? fail('permission_denied', 403)
    : win32Code === 2 || win32Code === 3 ? fail('path_not_found', 404)
    : fail('operation_failed', 500);
  throw Object.assign(error, { win32Code });
}

export function writeWindowsMcpRecord(tmp, target, json, creating) {
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, json);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    publishWindowsMcpFile(tmp, target, creating);
  } catch (error) {
    try { fs.unlinkSync(tmp); }
    catch (cleanup) { if (cleanup.code !== 'ENOENT') error.cleanupError = cleanup; }
    throw error;
  }
}
