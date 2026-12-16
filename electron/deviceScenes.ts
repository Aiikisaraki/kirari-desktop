import { execFile } from "node:child_process";
import { app, powerMonitor } from "electron";
import { environment } from "./environment";
import type { Care } from "./care";

// Return a category only. Window titles and process names stay inside the probe.
const probe = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class KirariWindow {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint id);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Bounds rect);
    public struct Bounds { public int left, top, right, bottom; }
}
"@
$handle = [KirariWindow]::GetForegroundWindow()
$bounds = [System.Windows.Forms.Screen]::FromHandle($handle).Bounds
$rect = New-Object KirariWindow+Bounds
if (![KirariWindow]::GetWindowRect($handle, [ref]$rect)) { return }
if ($rect.left -gt $bounds.Left -or $rect.top -gt $bounds.Top -or $rect.right -lt $bounds.Right -or $rect.bottom -lt $bounds.Bottom) { return }
[uint32]$processNumber = 0
$null = [KirariWindow]::GetWindowThreadProcessId($handle, [ref]$processNumber)
$name = (Get-Process -Id $processNumber).ProcessName
if ($name -in 'explorer','ShellExperienceHost','StartMenuExperienceHost') { return }
if ($name -in 'Zoom','wemeetapp','TencentMeeting','ms-teams','Teams','Webex') { 'meeting' } else { 'fullscreen' }
`;

export function monitorScenes(care: Care) {
    let generation = 0;
    let previous = "";
    function sample() {
        const token = ++generation;
        environment.shareScene = false;
        try {
            const settings = care.read();
            environment.shareScene = settings.shareScenes;
            const idle = powerMonitor.getSystemIdleState(600);
            if (idle !== "unknown") environment.setDevice("locked", idle === "locked");
            if (!settings.deviceScenes || idle !== "active" || process.platform !== "win32") {
                previous = "";
                environment.observeActivity(settings.deviceScenes && idle === "idle" ? "idle" : "");
                return;
            }
            execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe],
                { windowsHide: true, timeout: 6000 }, (error, stdout) => {
                    if (token !== generation) return;
                    const kind = error ? "" : stdout.trim();
                    const confirmed = kind === previous && (kind === "meeting" || kind === "fullscreen");
                    environment.observeActivity(confirmed ? kind : "");
                    previous = kind;
                });
        } catch {
            previous = "";
            environment.observeActivity("");
        }
    }
    const timer = setInterval(sample, 12000);
    sample();
    app.once("before-quit", () => {
        generation++;
        clearInterval(timer);
    });
}
