// Windows Script Host reads the security descriptor before any local build is executed.
var user = WScript.Arguments(1);
var fs = new ActiveXObject('Scripting.FileSystemObject');
var wmi = GetObject('winmgmts:root\\cimv2');

function allowed(path) {
  if (!/^[A-Za-z]:\\/.test(path) || fs.GetDrive(path.slice(0, 2)).DriveType !== 2) return false;
  var folder = fs.GetFolder(path);
  for (
    var current = folder;
    current;
    current = current.IsRootFolder ? null : current.ParentFolder
  ) {
    if (current.Attributes & 1024) return false;
  }
  var settingPath = 'Win32_LogicalFileSecuritySetting.Path="' + path.replace(/\\/g, '\\\\') + '"';
  var setting = wmi.Get(settingPath);
  var result = setting.ExecMethod_('GetSecurityDescriptor');
  if (result.ReturnValue !== 0 || !result.Descriptor) return false;
  var descriptor = result.Descriptor;
  if (
    descriptor.Owner.SIDString !== user ||
    !(descriptor.ControlFlags & 4) ||
    typeof descriptor.DACL !== 'unknown'
  )
    return false;
  var rules = new VBArray(descriptor.DACL).toArray();
  if (!rules.length) return false;
  var writable = 0x10000000 | 0x40000000 | 0x000d0156;
  for (var i = 0; i < rules.length; i++) {
    var rule = rules[i];
    var sid = rule.Trustee.SIDString;
    if (sid === user || sid === 'S-1-5-18' || sid === 'S-1-5-32-544') continue;
    if (rule.AceType !== 1 && rule.AccessMask & writable) return false;
  }
  return true;
}

function check(path) {
  if (allowed(path)) return;
  if (WScript.Arguments.length === 4)
    WScript.StdErr.WriteLine('not owned by the user alone, or writable by others: ' + path);
  WScript.Quit(1);
}

if (WScript.Arguments.length !== 2 && WScript.Arguments.length !== 4) WScript.Quit(1);
check(WScript.Arguments(0));
if (WScript.Arguments.length === 4) {
  check(WScript.Arguments(2));
  check(WScript.Arguments(3));
  WScript.StdOut.WriteLine('checked 3');
}
