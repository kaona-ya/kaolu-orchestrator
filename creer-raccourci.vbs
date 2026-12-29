' Kaolu Orchestrator (Windows) : cree (ou recree) le raccourci "Kaolu Orchestrator.lnk" dans ce dossier ET sur le
' Bureau. Double-clic ici, ou : npm run shortcut.
' - Application de bureau installee (npm install : node_modules\electron\dist\electron.exe) : le raccourci vise
'   directement electron.exe (ni console ni barre de navigateur), avec l'AppUserModelID de l'application, pour que la
'   fenetre et l'icone epinglee ne fassent qu'un dans la barre des taches. Il est ecrit par l'application elle-meme
'   (electron.exe <dossier> --creer-raccourci, voir electron/main.js).
' - Sinon (repli) : wscript.exe (sans console) + start-windows.vbs, qui ouvre le cockpit dans une fenetre de navigateur.
' Le raccourci contient des chemins absolus de ce poste : il n'est jamais versionne (.gitignore), on le recree ici.
' Ensuite : clic droit sur le raccourci > "Epingler a la barre des taches".
' Fichier en ASCII seulement : wscript le lit dans la page de code du systeme.
Option Explicit

Dim sh, fso, dossier, lnk, electron, code, source, bureau
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dossier = fso.GetParentFolderName(WScript.ScriptFullName)
electron = dossier & "\node_modules\electron\dist\electron.exe"
source = dossier & "\Kaolu Orchestrator.lnk"

If fso.FileExists(electron) Then
  ' 0 = rien d'affiche, True = attendre : l'application ecrit le raccourci puis quitte (code 0 si ecrit).
  code = sh.Run("""" & electron & """ """ & dossier & """ --creer-raccourci", 0, True)
  If code <> 0 Then
    WScript.Echo "Raccourci non ecrit (code " & code & ") : voir " & sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\KaonaOrchestrator\taches\bureau.log"
    WScript.Quit 1
  End If
Else
  ' wscript.exe (hote graphique, jamais l'hote console) : aucune fenetre noire au double-clic.
  Set lnk = sh.CreateShortcut(source)
  lnk.TargetPath = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\wscript.exe"
  lnk.Arguments = """" & dossier & "\start-windows.vbs"""
  lnk.WorkingDirectory = dossier
  lnk.IconLocation = dossier & "\icone.ico,0"
  lnk.Description = "Kaolu Orchestrator : sessions Claude Code, cartes et chantiers (127.0.0.1)"
  lnk.WindowStyle = 1
  lnk.Save
End If

' Copie sur le Bureau de l'utilisateur (remplace une ancienne copie).
bureau = sh.SpecialFolders("Desktop")
If Len(bureau) > 0 And fso.FileExists(source) Then
  fso.CopyFile source, bureau & "\Kaolu Orchestrator.lnk", True
End If

If fso.FileExists(electron) Then
  WScript.Echo "Raccourci cree (application de bureau) : " & source & vbCrLf & "Copie sur le Bureau : " & bureau
Else
  WScript.Echo "Raccourci cree (mode navigateur ; npm install installe l'application de bureau) : " & source & vbCrLf & "Copie sur le Bureau : " & bureau
End If
