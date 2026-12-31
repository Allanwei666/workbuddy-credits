' Silent autostart: bring the bridge supervisor up at logon without any window.
' Registered at HKCU\...\Run as: wscript.exe "startup.vbs"
Option Explicit

Dim sh, fso, dir, nodeExe, x, running

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)

running = False
On Error Resume Next
Set x = CreateObject("MSXML2.ServerXMLHTTP.6.0")
x.setTimeouts 600, 600, 600, 600
x.open "GET", "http://127.0.0.1:17871/health", False
x.send
If Err.Number = 0 Then
  If x.status = 200 Then running = True
End If
Err.Clear
On Error GoTo 0

If Not running Then
  nodeExe = "C:\Program Files\nodejs\node.exe"
  If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
  sh.Run """" & nodeExe & """ """ & dir & "\supervisor.js""", 0, False
End If
