// Windows Script Host reads the security descriptor before any local build is executed.
// Its arguments are a folder, the user and any further folders. The first refused one ends it.
var folders = WScript.Arguments.length - 1;
var user = WScript.Arguments(1);
var fs = new ActiveXObject('Scripting.FileSystemObject');
function driveType(path) {
  return /^[A-Za-z]:\\/.test(path) ? fs.GetDrive(path.slice(0, 2)).DriveType : null;
}

// Before creating a folder. This answer cannot stand in for a folder check.
if (folders === 1 && user === 'drive') {
  var type = driveType(WScript.Arguments(0));
  if (type === 2) {
    WScript.StdOut.WriteLine('local');
    WScript.Quit(0);
  }
  WScript.StdOut.WriteLine(type === 3 ? 'network 1' : 'refused 1');
  WScript.Quit(1);
}

var wmi = GetObject('winmgmts:root\\cimv2');

function allowed(path) {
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

// A refused folder is named by its number: this host writes no path of every language correctly.
function check(number, path) {
  // Only a fixed local disk can pass. A mapped network drive also has a drive letter.
  var drive = driveType(path);
  if (drive === 2 && allowed(path)) return;
  WScript.StdOut.WriteLine((drive === 3 ? 'network ' : 'refused ') + number);
  WScript.Quit(1);
}

if (folders < 1) WScript.Quit(1);
check(1, WScript.Arguments(0));
// A rename by leaf name cannot move the source into an existing directory.
// The FileSystemObject refuses an existing name, including a regular file.
if (folders === 3 && WScript.Arguments(2) === 'publish') {
  var staged = fs.GetFolder(WScript.Arguments(0));
  var name = WScript.Arguments(3);
  if (!name || name !== fs.GetFileName(name) || staged.Files.Count || staged.SubFolders.Count)
    WScript.Quit(1);
  try {
    staged.Name = name;
  } catch (error) {
    if (!fs.FolderExists(fs.BuildPath(staged.ParentFolder.Path, name))) WScript.Quit(1);
    WScript.StdOut.WriteLine('competing');
    WScript.Quit(0);
  }
  WScript.StdOut.WriteLine('published');
  WScript.Quit(0);
}
for (var next = 2; next <= folders; next++) check(next, WScript.Arguments(next));
WScript.StdOut.WriteLine('checked ' + folders);
