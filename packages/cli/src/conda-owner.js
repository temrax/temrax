// Reads only the owner SID of one Windows folder and compares it to the caller's SID.
var env = WScript.CreateObject('WScript.Shell').Environment('Process');
var folder = env('Folder');
var user = env('UserSid');
if (!folder || !user) WScript.Quit(2);
if (folder.indexOf('\\\\?\\UNC\\') === 0) folder = '\\\\' + folder.slice(8);
else if (folder.indexOf('\\\\?\\') === 0) folder = folder.slice(4);
if (folder.length > 3 && folder.charAt(folder.length - 1) === '\\')
  folder = folder.slice(0, folder.length - 1);
var wmi = GetObject('winmgmts:root\\cimv2');
var escaped = folder.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
var settingPath = 'Win32_LogicalFileSecuritySetting.Path="' + escaped + '"';
var setting = wmi.Get(settingPath);
var result = setting.ExecMethod_('GetSecurityDescriptor');
if (result.ReturnValue !== 0 || !result.Descriptor || !result.Descriptor.Owner) WScript.Quit(1);
var owner = result.Descriptor.Owner.SIDString;
WScript.StdOut.WriteLine(typeof owner === 'string' && owner === user ? 'True' : 'False');
