' WorkBuddy Bridge launcher - double click: start (hidden) + open dashboard.
' Started by wscript.exe, so no console window ever appears.
Option Explicit

Dim sh, fso, dir, nodeExe, i, up

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)

nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

If Not Healthy() Then
  ' hidden window (0) -> supervisor.js -> hidden bridge.js
  sh.Run """" & nodeExe & """ """ & dir & "\supervisor.js""", 0, False
End If

' wait up to ~25s for the port to answer, then open the dashboard
up = False
For i = 1 To 36
  WScript.Sleep 700
  If Healthy() Then
    up = True
    Exit For
  End If
Next

If up Then
  sh.Run "http://127.0.0.1:17871/dashboard", 1, False
Else
  MsgBox "WorkBuddy bridge did not start. See logs\bridge.log under:" & vbCrLf & dir, 48, "WorkBuddy"
End If

Function Healthy()
  Dim x
  Healthy = False
  On Error Resume Next
  Set x = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  x.setTimeouts 600, 600, 600, 600
  x.open "GET", "http://127.0.0.1:17871/health", False
  x.send
  If Err.Number = 0 Then
    If x.status = 200 Then Healthy = True
  End If
  Err.Clear
  On Error GoTo 0
End Function
