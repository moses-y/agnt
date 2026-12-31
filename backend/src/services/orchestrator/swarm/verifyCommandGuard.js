/**
 * verifyCommandGuard.js — command policy for read-only verification shells
 * (critic subagents and tool-equipped goal evaluators).
 */

const BLOCKED_SHELL_PATTERNS = [
  { pattern: /(^|[\s;&|])(rm|rmdir|del|erase|rd|unlink|shred)\b/i, reason: 'file deletion is not permitted in read-only verification mode' },
  { pattern: /(^|[\s;&|])(mv|move|ren|rename|cp|copy|xcopy|robocopy|chmod|chown|icacls|attrib)\b/i, reason: 'file mutation is not permitted in read-only verification mode' },
  { pattern: /(^|[\s;&|])(mkdir|md|touch|tee|dd|truncate|mklink)\b/i, reason: 'filesystem creation/writing is not permitted in read-only verification mode' },
  { pattern: /(^|[\s;&|])git\s+(add|commit|push|pull|fetch|merge|rebase|reset|checkout|switch|restore|clean|cherry-pick|revert|stash|branch\s+-[dDmM]|tag\s+-d|worktree\s+(add|remove))\b/i, reason: 'mutating git commands are not permitted in read-only verification mode' },
  { pattern: /(^|[\s;&|])(npm|pnpm|yarn|bun)\s+(install|i|add|remove|uninstall|update|up|publish|version|link|ci)\b/i, reason: 'package installation/mutation is not permitted in read-only verification mode' },
  { pattern: /(^|[\s;&|])(pip|pip3|uv|poetry|cargo)\s+(install|uninstall|add|remove|publish)\b/i, reason: 'package installation/mutation is not permitted in read-only verification mode' },
  { pattern: /(^|[\s;&|])(curl|wget|invoke-webrequest|iwr)\b/i, reason: 'network requests via shell are not permitted in read-only verification mode' },
  { pattern: /(^|[^0-9>&])>{1,2}\s*(?!nul\b|\/dev\/null\b|&[12]\b)/i, reason: 'file output redirection is not permitted in read-only verification mode' },
  { pattern: /(^|[\s;&|])sed\s+-i\b/i, reason: 'in-place file editing is not permitted in read-only verification mode' },
  { pattern: /\b(writeFile|writeFileSync|appendFile|appendFileSync|unlinkSync|rmSync|mkdirSync|renameSync)\b/i, reason: 'inline filesystem write calls are not permitted in read-only verification mode' },
];

export function checkVerifyCommand(command) {
  const text = String(command || '').trim();
  if (!text) return { allowed: false, reason: 'command is required' };
  for (const rule of BLOCKED_SHELL_PATTERNS) {
    if (rule.pattern.test(text)) {
      return { allowed: false, reason: rule.reason };
    }
  }
  return { allowed: true };
}

export default { checkVerifyCommand };
