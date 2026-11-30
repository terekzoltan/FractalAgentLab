# Private Windows writer. Acquire both existing files before touching either.
param([switch]$WaitForGrant)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding($false, $true)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$handles = @()
$readLocks = @()
$mutexes = @()
$images = @{}
$phase = 0
$status = 'BLOCKED'
$reason = 'WRITER_UNAVAILABLE'
$hashes = @()
function Hash-Stream($stream) {
  $hash = [Security.Cryptography.SHA256]::Create()
  try {
    $stream.Position = 0
    return ([BitConverter]::ToString($hash.ComputeHash($stream))).Replace('-','').ToLowerInvariant()
  } finally { $hash.Dispose() }
}
function Mark([string]$file, [string]$value) {
  $marker = [IO.File]::Open($file, 'CreateNew', 'Write', 'None')
  try {
    $bytes = $utf8.GetBytes($value)
    $marker.Write($bytes, 0, $bytes.Length)
    $marker.Flush($true)
  } finally { $marker.Dispose() }
}
try {
  # Evaluate the path and link count of each open handle. Later writes use that same handle.
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class PlacementHandle {
  [StructLayout(LayoutKind.Sequential)] struct Info {
    public uint attr; public System.Runtime.InteropServices.ComTypes.FILETIME created, access, written;
    public uint volume, sizeHigh, sizeLow, links, idHigh, idLow;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle f, out Info i);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint GetFinalPathNameByHandle(SafeFileHandle f, StringBuilder p, uint n, uint flags);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint n);
  public static bool Matches(SafeFileHandle f, string expected) {
    // Expand DOS 8.3 spellings lexically. Following a junction here would defeat the final-handle fence.
    var longPath = new StringBuilder(32768);
    uint length = GetLongPathName(expected, longPath, (uint)longPath.Capacity);
    if (length == 0 || length >= longPath.Capacity) return false;
    string lexical = longPath.ToString();
    string qualified = lexical.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + lexical.Substring(2) : @"\\?\" + lexical;
    Info i; var p = new StringBuilder(32768);
    uint n = GetFinalPathNameByHandle(f, p, (uint)p.Capacity, 0);
    return n > 0 && n < p.Capacity && GetFileInformationByHandle(f, out i) && i.links == 1 &&
      qualified.Equals(p.ToString(), StringComparison.OrdinalIgnoreCase);
  }
}
'@
  if ($WaitForGrant) { [Console]::WriteLine('READY'); [Console]::Out.Flush() }
  $req = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $root = [IO.Path]::GetFullPath([string]$req.root)
  if ($req.placementDigest -cnotmatch '^[a-f0-9]{64}$' -or $req.files.Count -ne 2 -or
      ([IO.Path]::GetFileName([string]$req.files[0].path) -cnotmatch '^Combined-Execution-(Sequencing-)?Plan\.md$') -or
      [IO.Path]::GetFileName([string]$req.files[1].path) -cne 'PROJECT_STATE.md') { throw 'INVALID_INPUT' }
  # Recheck the validated protected bytes under the SQLite authority transaction. Hold them
  # through both writes so revoking the grant and applying it have a defined order.
  $protected = @(@{path=(Join-Path ([string]$req.privateDirectory) 'router-config.json'); sha256=$req.configSha256})
  if ($req.evidence) {
    $evidencePath = [IO.Path]::GetFullPath((Join-Path $root $req.evidence.path))
    if (-not $evidencePath.StartsWith($root.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'PATH_UNSAFE' }
    $protected += @{path=$evidencePath;sha256=$req.evidence.sha256}
  }
  $reason = 'PLACEMENT_AUTHORITY_OR_EVIDENCE_CHANGED'
  foreach ($source in $protected) {
    $lock = [IO.File]::Open($source.path,'Open','Read','Read')
    $readLocks += $lock
    if (-not [PlacementHandle]::Matches($lock.SafeFileHandle,$source.path) -or (Hash-Stream $lock) -cne $source.sha256) { throw $reason }
  }
  # Share the exact State mutex with the projection writer, including its final Replace.
  $statePath = [IO.Path]::GetFullPath((Join-Path $root $req.files[1].path))
  $reason = 'PLACEMENT_STATE_WRITER_BUSY'
  # Preserve the enrolled mutex for existing writers and share a long-name mutex across DOS aliases.
  foreach ($key in @($statePath.ToLowerInvariant(),(Get-Item -LiteralPath $statePath -Force).FullName.ToLowerInvariant()) | Select-Object -Unique) {
    $nameBytes = [IO.MemoryStream]::new($utf8.GetBytes($key))
    try { $name = 'Local\FAL.ObservedProgress.' + (Hash-Stream $nameBytes) } finally { $nameBytes.Dispose() }
    $mutex = New-Object Threading.Mutex($false,$name)
    try { $held=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held=$true }
    if (-not $held) { $mutex.Dispose(); throw $reason }
    $mutexes += $mutex
  }
  $receipts = Join-Path ([string]$req.privateDirectory) 'epic-placement-receipts'
  $base = Join-Path $receipts ([string]$req.placementDigest)
  $binding = [string]$req.operationId
  $reason = 'PLACEMENT_RECEIPT_UNCERTAIN'
  foreach ($part in @('.combined','.complete')) {
    if ([IO.File]::Exists($base+$part)) {
      if ([IO.File]::ReadAllText($base+$part) -cne $binding -or ($part -ceq '.complete' -and $phase -ne 1)) { throw $reason }
      $phase++
    }
  }
  $reason = 'PLACEMENT_FILES_BUSY_OR_UNSAFE'
  foreach ($file in $req.files) {
    $full = [IO.Path]::GetFullPath((Join-Path $root $file.path))
    if (-not $full.StartsWith($root.TrimEnd('\') + '\',[StringComparison]::OrdinalIgnoreCase) -or
        $file.path -match '(^|/)[.]{1,2}(/|$)|[\\:]') { throw $reason }
    $handle = [IO.File]::Open($full, 'Open', 'ReadWrite', 'Read')
    $handles += $handle
    if (-not [PlacementHandle]::Matches($handle.SafeFileHandle,$full)) { throw $reason }
    $hashes += Hash-Stream $handle
  }
  $reason = 'PLACEMENT_PREIMAGE_CHANGED'
  for ($i=0; $i -lt 2; $i++) {
    $file = $req.files[$i]
    $expected = if ($i -lt $phase) { $file.after } else { $file.before }
    if ($hashes[$i] -cne $expected) {
      if ($i -ge $phase -and [IO.File]::Exists($base+".original-"+$i) -and ($phase -eq 0 -or $hashes[$i] -ceq $file.after)) {
        $reason = 'PLACEMENT_WRITE_UNCERTAIN'
      }
      throw $reason
    }
    if ($i -ge $phase) {
      # Reconstruct a single insertion on the locked original; the interface accepts no replacement bytes.
      if ([string]::IsNullOrWhiteSpace($file.line) -or [string]::IsNullOrWhiteSpace($file.anchor) -or
          $file.line -match '[\x00-\x1f\x7f\u0085\u2028\u2029]' -or $file.anchor -match '[\x00-\x1f\x7f\u0085\u2028\u2029]' -or
          ($i -eq 0 -and $file.line -notmatch '^\|.+\|$') -or ($i -eq 1 -and $file.line -notmatch '^- \S')) { throw $reason }
      $original = [IO.MemoryStream]::new()
      try {
        $handles[$i].Position = 0
        $handles[$i].CopyTo($original)
        $content = $utf8.GetString($original.ToArray())
      } finally { $original.Dispose() }
      $matchesFound = [regex]::Matches($content,'(?m)^'+[regex]::Escape($file.anchor)+'(\r?\n|\z)')
      if ($matchesFound.Count -ne 1) { throw $reason }
      $match = $matchesFound[0]
      $end = $match.Index + $match.Length
      $nl = $match.Groups[1].Value
      if ($nl) { $insert = $file.line + $nl }
      else { $nl = if ($content.Contains([string][char]13+[char]10)) { [string][char]13+[char]10 } else { [string][char]10 }; $insert = $nl + $file.line }
      $images[$i] = $utf8.GetBytes($content.Insert($end,$insert))
      $candidate = [IO.MemoryStream]::new($images[$i])
      try { if ((Hash-Stream $candidate) -cne $file.after) { throw $reason } } finally { $candidate.Dispose() }
    }
  }
  if ($phase -eq 2) { $status = 'ALREADY_APPLIED' }
  else {
    [void][IO.Directory]::CreateDirectory($receipts)
    # Preserve and flush both original byte images before the first project write.
    $reason = 'PLACEMENT_BACKUP_UNVERIFIED'
    for ($i=0; $i -lt 2; $i++) {
      $backup = $base + ".original-" + $i
      if (-not [IO.File]::Exists($backup)) {
        if ($phase -gt 0) { throw $reason }
        $copy = [IO.File]::Open($backup, 'CreateNew', 'Write', 'None')
        try { $handles[$i].Position=0; $handles[$i].CopyTo($copy); $copy.Flush($true) } finally { $copy.Dispose() }
      }
      $saved = [IO.File]::Open($backup, 'Open', 'Read', 'Read')
      try {
        if (-not [PlacementHandle]::Matches($saved.SafeFileHandle,$backup) -or (Hash-Stream $saved) -cne $req.files[$i].before) { throw $reason }
      } finally { $saved.Dispose() }
    }
    for ($i=$phase; $i -lt 2; $i++) {
      $reason = 'PLACEMENT_WRITE_UNCERTAIN'
      $handle = $handles[$i]
      $file = $req.files[$i]
      $bytes = $images[$i]
      $handle.Position = 0
      $handle.Write($bytes, 0, $bytes.Length)
      $handle.SetLength($bytes.Length)
      $handle.Flush($true)
      $hashes[$i] = Hash-Stream $handle
      if ($hashes[$i] -cne $file.after) { throw $reason }
      $part = if ($i -eq 0) { '.combined' } else { '.complete' }
      Mark ($base + $part) $binding
      $phase++
    }
    $status = 'APPLIED'
  }
  $reason = $null
} catch {
  if ($phase -eq 1) { $status = 'PARTIAL' }
  if ($reason -eq 'PLACEMENT_WRITE_UNCERTAIN' -or $reason -eq 'PLACEMENT_RECEIPT_UNCERTAIN') { $status = 'UNCERTAIN' }
} finally {
  foreach ($handle in ($handles + $readLocks)) { $handle.Dispose() }
  foreach ($mutex in $mutexes) { $mutex.ReleaseMutex(); $mutex.Dispose() }
}
@{status=$status; reason=$reason; confirmedFiles=$phase; observedSha256=$hashes;
  files=@($req.files | ForEach-Object { @{path=$_.path; beforeSha256=$_.before; afterSha256=$_.after} })} | ConvertTo-Json -Compress -Depth 4
