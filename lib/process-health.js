import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const minute = 60000;
const limit = 1536 * 1048576;
const fields = ['count', 'rss', 'handles'];
const valid = group => fields.every(key => Number.isSafeInteger(group?.[key]) && group[key] >= 0);
function clean(group) {
  if (!valid(group)) throw Error('Invalid process counters');
  return Object.fromEntries(fields.map(key => [key, group[key]]));
}

// Node in the desktop host has no Electron app.getAppMetrics(). Use a hidden,
// time-limited local query. No CommandLine, executable paths or window titles.
// The helper only returns counters for related processes and excludes itself.
const query = String.raw`
$ErrorActionPreference='Stop'
$hostId = [int]$env:LOOP_GUARD_SAMPLE_HOST
$rows = Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,WorkingSetSize,HandleCount
$byId = @{}
$children = @{}
foreach ($p in $rows) {
  $id = [int]$p.ProcessId
  $owner = [int]$p.ParentProcessId
  $byId[$id] = $p
  if (!$children.ContainsKey($owner)) { $children[$owner] = [Collections.Generic.List[int]]::new() }
  $children[$owner].Add($id)
}
$root = $byId[$hostId]
if (!$root -or !$root.CreationDate) { throw 'Missing host' }
$parent = $byId[[int]$root.ParentProcessId]
function Get-GuardGroup([int]$start, [bool]$desktop) {
  $q = [Collections.Generic.Queue[int]]::new()
  $seen = @{}
  $q.Enqueue($start)
  $counter = @{ count = 0; rss = 0L; handles = 0L }
  while ($q.Count) {
    $id = $q.Dequeue()
    if ($seen.ContainsKey($id) -or $id -eq $PID) { continue }
    $seen[$id] = $true
    $node = $byId[$id]
    if ($desktop -and ($id -eq $hostId -or $node.Name -ne $root.Name)) { continue }
    if ($id -ne $hostId) {
      $counter.count++
      $counter.rss += [long]$node.WorkingSetSize
      $counter.handles += [long]$node.HandleCount
    }
    foreach ($child in $children[$id]) {
      if ($byId[$child].CreationDate -and $byId[$child].CreationDate -ge $node.CreationDate) { $q.Enqueue($child) }
    }
  }
  return $counter
}
$ui = $null
if ($parent -and $root.Name -eq 'DeepSeek Harness.exe' -and $parent.Name -eq $root.Name -and $parent.CreationDate -and $parent.CreationDate -le $root.CreationDate) {
  $ui = Get-GuardGroup ([int]$parent.ProcessId) $true
}
@{ desktop = $ui; children = (Get-GuardGroup $hostId $false) } | ConvertTo-Json -Compress
`;

export async function windowsCounters(signal, pid = process.pid) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) throw Error('Unsupported process');
  const root = process.env.SystemRoot;
  const bin = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(bin, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', query], {
    windowsHide: true, signal, timeout: 8000, maxBuffer: 16384,
    env: { SystemRoot: root, WINDIR: root, PATH: path.dirname(bin) + ';' + path.join(root, 'System32'), LOOP_GUARD_SAMPLE_HOST: String(pid) }
  });
  const data = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  return { desktop: data.desktop === null ? null : clean(data.desktop), children: clean(data.children) };
}

export class ProcessHealth {
  constructor(read = process.platform === 'win32' && path.basename(process.execPath).toLowerCase() === 'deepseek harness.exe' ? windowsCounters : null) {
    this.read = read;
    this.samples = [];
    this.closed = false;
    this.error = '';
    this.warnings = [];
    this.next = 0;
  }
  poll(at) {
    if (this.closed || !this.read || this.pending || at < this.next && this.next - at <= 5 * minute) return;
    this.next = at + 5 * minute;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.pending = (async () => {
      const raw = await this.read(signal);
      if (signal.aborted) return;
      const last = this.samples.at(-1);
      if (last && (at <= last.at || at - last.at > 7 * minute)) this.samples.length = 0;
      const item = { at, desktop: raw.desktop === null ? null : clean(raw.desktop), children: clean(raw.children) };
      this.samples.push(item);
      if (this.samples.length > 12) this.samples.shift();
      this.error = ''; this.warnings = [];
      for (const [group, label] of [['desktop', '桌面界面组'], ['children', '宿主子进程']]) {
        const recent = this.samples.slice(-3).map(s => s[group]);
        if (recent.length !== 3 || recent.some(g => !g)) continue;
        const base = this.samples.at(-4)?.[group];
        const high = recent.every(g => g.rss >= limit);
        const growth = base && recent.every(g => g.rss >= base.rss * 1.5 && g.rss >= base.rss + 256 * 1048576);
        if (high || growth) this.warnings.push({ code: group + '_MEMORY', level: 'warning', text: label + (high ? '工作集连续偏高。' : '工作集较十五分钟前持续偏高。') });
        if (base && recent.every(g => g.handles >= base.handles + 500 && g.handles >= base.handles * 2)) {
          this.warnings.push({ code: group + '_HANDLES', level: 'warning', text: label + '句柄数持续偏高。' });
        }
      }
    })().catch(() => {
      if (signal.aborted) return;
      this.error = '扩展进程采样失败，五分钟后重试。';
      this.samples.length = 0;
      this.warnings = [];
    }).finally(() => { this.pending = null; });
    return this.pending;
  }
  snapshot() {
    const latest = this.samples.at(-1);
    return { enabled: !!this.read, error: this.error, intervalSeconds: 300,
      latest: latest ? structuredClone(latest) : null, sampleCount: this.samples.length };
  }
  close() { this.closed = true; this.controller?.abort(); }
}
