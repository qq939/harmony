' run-supervise.vbs — 隐藏启动 harmony 监督脚本（不弹蓝色控制台窗口）。
' 计划任务 HarmonySupervise 的动作: wscript.exe //B "C:\Users\qq939\Downloads\harmony\run-supervise.vbs"
' wscript 是 GUI 子系统程序（无控制台），Run 窗口样式 0 = 隐藏子 powershell。
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""C:\Users\qq939\Downloads\harmony\supervise-harmony.ps1""", 0, True
