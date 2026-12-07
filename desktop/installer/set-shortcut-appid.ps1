# Write the application identifier (System.AppUserModel.ID) into a Windows shortcut, and report what the shortcut carries now.
# Windows finds an app on the Start menu by this identifier; only then does a notification banner show the app's
# name and icon instead of a bare identifier string. WScript.Shell's shortcut object does not know this property,
# so the system's own interfaces are called directly to write it, and the Shell is asked to read it back.
#   set-shortcut-appid.ps1 -File <shortcut .lnk> -AppId <identifier>   write it, print what the shortcut carries afterwards
#   set-shortcut-appid.ps1 -File <shortcut .lnk>                      only read it
# ASCII only source.
param([string]$File, [string]$AppId)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $File)) { throw "shortcut not found: $File" }

if ($AppId) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace ChatNoGPT {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")] public class ShellLink { }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
  public interface IShellLinkW {
    void GetPath(StringBuilder file, int size, IntPtr data, uint flags);
    void GetIDList(out IntPtr idl);
    void SetIDList(IntPtr idl);
    void GetDescription(StringBuilder s, int n);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetWorkingDirectory(StringBuilder s, int n);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetArguments(StringBuilder s, int n);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetHotkey(out short key);
    void SetHotkey(short key);
    void GetShowCmd(out int cmd);
    void SetShowCmd(int cmd);
    void GetIconLocation(StringBuilder s, int n, out int index);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string s, int index);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string s, uint reserved);
    void Resolve(IntPtr hwnd, uint flags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string s);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0000010B-0000-0000-C000-000000000046")]
  public interface IPersistFile {
    void GetClassID(out Guid c);
    void IsDirty();
    void Load([MarshalAs(UnmanagedType.LPWStr)] string file, uint mode);
    void Save([MarshalAs(UnmanagedType.LPWStr)] string file, bool remember);
    void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string file);
    void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string file);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
  public interface IPropertyStore {
    void GetCount(out int count);
    void GetAt(int index, out PropertyKey key);
    void GetValue(ref PropertyKey key, out PropVariant value);
    void SetValue(ref PropertyKey key, ref PropVariant value);
    void Commit();
  }
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  public struct PropertyKey { public Guid FormatId; public int Id; }
  [StructLayout(LayoutKind.Explicit, Size = 16)]
  public struct PropVariant { [FieldOffset(0)] public ushort Type; [FieldOffset(8)] public IntPtr Text; }
  public static class Shortcut {
    // PKEY_AppUserModel_ID
    static PropertyKey AppIdKey() { return new PropertyKey { FormatId = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = 5 }; }
    public static void WriteAppId(string file, string appId) {
      // 2 = open the shortcut for reading and writing
      IShellLinkW link = (IShellLinkW)new ShellLink();
      ((IPersistFile)link).Load(file, 2);
      PropertyKey key = AppIdKey();
      // 31 = the value is a string
      PropVariant value = new PropVariant { Type = 31, Text = Marshal.StringToCoTaskMemUni(appId) };
      try {
        IPropertyStore store = (IPropertyStore)link;
        store.SetValue(ref key, ref value);
        store.Commit();
        ((IPersistFile)link).Save(file, true);
      } finally {
        Marshal.FreeCoTaskMem(value.Text);
      }
    }
  }
}
'@
  [ChatNoGPT.Shortcut]::WriteAppId($File, $AppId)
}

# Reading it back: ask the Shell, which is what Windows uses when it looks the app up for a notification
$shellApplication = New-Object -ComObject Shell.Application
$item = $shellApplication.Namespace((Split-Path -Parent $File)).ParseName((Split-Path -Leaf $File))
$item.ExtendedProperty('System.AppUserModel.ID')
