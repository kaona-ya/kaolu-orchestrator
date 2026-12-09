' Kaona Orchestrator (Windows) : double-clic pour ouvrir le cockpit, sans console.
' - Application de bureau (Electron installe par npm install) : node_modules\electron\dist\electron.exe ouvre la fenetre
'   "Kaona Orchestrator" ; elle demarre elle-meme le serveur local (127.0.0.1) et l'arrete a sa fermeture. Deja
'   ouverte : la fenetre revient au premier plan.
' - Repli (Electron absent, ou --navigateur) : node serveur.js --fenetre tourne cache, sur 127.0.0.1 et un port
'   ephemere, et ouvre une fenetre d'application (Edge --app, sinon Chrome --app, sinon le navigateur par defaut). Le
'   serveur s'arrete quand ses fenetres sont fermees, ou par "Quitter".
' - Journaux : %LOCALAPPDATA%\KaonaOrchestrator\taches\lanceur.log (serveur) et bureau.log (application de bureau).
' Arguments acceptes (liste fermee) : --essai (rien n'est envoye a Claude Code), --navigateur (mode de repli).
' Fichier en ASCII seulement : wscript le lit dans la page de code du systeme.
Option Explicit

Dim sh, fso, dossier, commande, code, i, arg, essai, navigateur, electron, nodeExe, journal
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dossier = fso.GetParentFolderName(WScript.ScriptFullName)
journal = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\KaonaOrchestrator\taches"

essai = False
navigateur = False
For i = 0 To WScript.Arguments.Count - 1
  arg = WScript.Arguments(i)
  If arg = "--essai" Then essai = True
  If arg = "--navigateur" Then navigateur = True
Next

sh.CurrentDirectory = dossier
electron = dossier & "\node_modules\electron\dist\electron.exe"

If Not fso.FolderExists(dossier & "\node_modules") Then
  MsgBox "Les dependances ne sont pas installees." & vbCrLf & vbCrLf & _
    "Ouvre un terminal dans ce dossier et lance :" & vbCrLf & "  npm install" & vbCrLf & vbCrLf & _
    "(Node.js 22.12 ou plus requis : https://nodejs.org)", vbExclamation, "Kaona Orchestrator"
  WScript.Quit 1
End If

If Not navigateur And fso.FileExists(electron) Then
  ' Application de bureau : electron.exe est une application graphique (aucune console). 1 = fenetre normale,
  ' False = ne pas attendre (l'application gere sa fermeture et son instance unique).
  commande = """" & electron & """ """ & dossier & """"
  If essai Then commande = commande & " --essai"
  On Error Resume Next
  sh.Run commande, 1, False
  If Err.Number <> 0 Then
    MsgBox "L'application de bureau n'a pas demarre : " & Err.Description & vbCrLf & _
      "Repli : start-windows.vbs --navigateur", vbCritical, "Kaona Orchestrator"
    WScript.Quit 1
  End If
  WScript.Quit 0
End If

' (Audit P1-3) Le Node de C:\Program Files\nodejs d'abord ; le PATH seulement s'il n'y est pas.
nodeExe = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node"

' (Audit P2-1) Node.js 22.12 ou plus : Electron 45 l'exige. Code 0 = assez recent ; 1 = trop ancien ; autre = introuvable.
On Error Resume Next
verif = sh.Run("""" & nodeExe & """ -e ""const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)""", 0, True)
If Err.Number = 0 And verif = 1 Then
  MsgBox "Ce cockpit demande Node.js 22.12 ou plus (Electron 45)." & vbCrLf & "Installe la version actuelle : https://nodejs.org", vbCritical, "Kaona Orchestrator"
  WScript.Quit 1
End If
Err.Clear
On Error GoTo 0
commande = """" & nodeExe & """ """ & dossier & "\serveur.js"" --fenetre"
If essai Then commande = commande & " --essai"

On Error Resume Next
' 0 = fenetre cachee, True = attendre la fin du serveur (wscript reste invisible lui aussi).
code = sh.Run(commande, 0, True)
If Err.Number <> 0 Then
  MsgBox "Node.js est introuvable : installe Node.js 22.12 ou plus (https://nodejs.org), ou ajoute-le au PATH." & vbCrLf & Err.Description, vbCritical, "Kaona Orchestrator"
  WScript.Quit 1
End If
On Error GoTo 0

If code <> 0 Then
  MsgBox "Le cockpit n'a pas demarre (code " & code & ")." & vbCrLf & _
    "Details : " & journal & "\lanceur.log", vbExclamation, "Kaona Orchestrator"
End If
