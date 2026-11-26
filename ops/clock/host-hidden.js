// host-hidden.js: Windows only. Starts Nova's host with no window, for the Task Scheduler task that ops/service.mjs
// installs. Linux needs no such glue: the systemd user service runs node directly.
//
// This is JScript for Windows Script Host, not Node: the task runs it as `wscript.exe //B //NoLogo host-hidden.js
// <node.exe> <host.mjs> [--dry]`. wscript has no console of its own, and WScript.Shell.Run with window style 0 starts
// node hidden. A console program started by Task Scheduler is otherwise handed to Windows Terminal, the default
// terminal on Windows 11, which ignores a hidden window style: the host would run in a visible window, and closing that
// window would stop it. Run waits for node to exit and this script exits with node's exit code, so a crash is still a
// failure the task can see. JScript, not VBScript: Windows is retiring VBScript.
//
// ES3 only (the Windows Script Host engine): var, no arrow functions. British English in prose.

var args = WScript.Arguments;
if (args.length < 2 || args.length > 3) WScript.Quit(2);
if (args.length === 3 && args(2) !== '--dry') WScript.Quit(2);
var quote = function (s) { return '"' + String(s).replace(/"/g, '') + '"'; };
var line = quote(args(0)) + ' ' + quote(args(1)) + (args.length === 3 ? ' --dry' : '');
var shell = new ActiveXObject('WScript.Shell');
WScript.Quit(shell.Run(line, 0, true));
