param(
    [Parameter(Mandatory = $true)]
    [string]$Path
)

$ErrorActionPreference = 'Stop'
$executable = (Resolve-Path -LiteralPath $Path).Path

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class MetisShellNotification
{
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern void SHChangeNotify(
        uint eventId, uint flags, string item1, IntPtr item2);
}
"@

# Notify Explorer about the replaced executable and its parent folder.
# SHCNF_PATHW | SHCNF_FLUSH requests a synchronous Unicode-path notification.
[MetisShellNotification]::SHChangeNotify(0x00002000, 0x00001005, $executable, [IntPtr]::Zero)
[MetisShellNotification]::SHChangeNotify(0x00001000, 0x00001005, (Split-Path -Parent $executable), [IntPtr]::Zero)
