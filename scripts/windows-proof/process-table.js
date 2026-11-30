var run = WScript.Arguments(0);
if (!/^[0-9a-f-]{36}$/.test(run)) WScript.Quit(2);
var service = GetObject('winmgmts:root\\cimv2');
var query =
  'SELECT ProcessId, ParentProcessId, CreationDate, CommandLine FROM Win32_Process ' +
  "WHERE Name = 'node.exe' AND CommandLine LIKE '%" +
  run +
  "%'";
var rows = service.ExecQuery(query);
for (var items = new Enumerator(rows); !items.atEnd(); items.moveNext()) {
  var row = items.item();
  var suffix = new RegExp(run + '"?\\s+"?([a-z]+)"?$').exec(row.CommandLine);
  if (suffix)
    WScript.Echo([suffix[1], row.ProcessId, row.ParentProcessId, row.CreationDate].join(' '));
}
