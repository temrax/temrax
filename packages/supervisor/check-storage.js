// Windows Script Host reads the security descriptor before any local build is executed.
var path = WScript.Arguments(0);
var user = WScript.Arguments(1);
var fs = new ActiveXObject('Scripting.FileSystemObject');
var wmi = GetObject('winmgmts:root\\cimv2');
if (!/^[A-Za-z]:\\/.test(path) || fs.GetDrive(path.slice(0, 2)).DriveType !== 2) WScript.Quit(1);
var folder = fs.GetFolder(path);
for (var current = folder; current; current = current.IsRootFolder ? null : current.ParentFolder) {
  if (current.Attributes & 1024) WScript.Quit(1);
}
var settingPath = 'Win32_LogicalFileSecuritySetting.Path="' + path.replace(/\\/g, '\\\\') + '"';
var setting = wmi.Get(settingPath);
var result = setting.ExecMethod_('GetSecurityDescriptor');
if (result.ReturnValue !== 0 || !result.Descriptor) WScript.Quit(1);
var descriptor = result.Descriptor;
// A diagnostic query never authorizes a directory for use as a job folder.
if (WScript.Arguments.length === 3 && WScript.Arguments(2) === 'project-owner') {
  if (descriptor.Owner.SIDString === 'S-1-5-32-544') WScript.Echo('administrators');
  WScript.Quit(1);
}
if (
  descriptor.Owner.SIDString !== user ||
  !(descriptor.ControlFlags & 4) ||
  typeof descriptor.DACL !== 'unknown'
)
  WScript.Quit(1);
var rules = new VBArray(descriptor.DACL).toArray();
if (!rules.length) WScript.Quit(1);
var writable = 0x10000000 | 0x40000000 | 0x000d0156;
for (var i = 0; i < rules.length; i++) {
  var rule = rules[i];
  var sid = rule.Trustee.SIDString;
  if (sid === user || sid === 'S-1-5-18' || sid === 'S-1-5-32-544') continue;
  if (rule.AceType !== 1 && rule.AccessMask & writable) WScript.Quit(1);
}
