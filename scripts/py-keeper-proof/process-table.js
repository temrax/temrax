// The independent OS witness: WMI's process table, read through the inbox script host. It lists
// the proof's node.exe and python.exe processes that carry the run marker, with their role.
var run = WScript.Arguments(0);
if (!/^[0-9a-f-]{36}$/.test(run)) WScript.Quit(2);
var service = GetObject('winmgmts:root\\cimv2');
var query =
  'SELECT ProcessId, ParentProcessId, CreationDate, CommandLine FROM Win32_Process ' +
  "WHERE (Name = 'node.exe' OR Name = 'python.exe') AND CommandLine LIKE '%" +
  run +
  "%'";
var rows = service.ExecQuery(query);
for (var items = new Enumerator(rows); !items.atEnd(); items.moveNext()) {
  var row = items.item();
  var line = String(row.CommandLine);
  // A keeper's own command line names its workload; the keeper is no workload process.
  if (/keeper\.py/.test(line)) continue;
  var role =
    /witness\.py"?\s+"?([a-z-]+)/.exec(line) || new RegExp(run + '"?\\s+"?([a-z]+)"?$').exec(line);
  if (role) WScript.Echo([role[1], row.ProcessId, row.ParentProcessId, row.CreationDate].join(' '));
}
