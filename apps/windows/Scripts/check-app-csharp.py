#!/usr/bin/env python3
"""Compiles the WinUI app's C# on any OS, without the XAML compiler (which only runs on Windows).

The XAML compiler generates InitializeComponent and a field for each x:Name. This script writes those as stubs, then
builds every .cs file of SeyaliAgent against the real Windows App SDK and Windows SDK reference assemblies. XAML markup,
x:Bind expressions and resources are not checked: build on Windows for that.

Usage: python3 apps/windows/Scripts/check-app-csharp.py
"""
import pathlib
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

app = pathlib.Path(__file__).resolve().parent.parent / "SeyaliAgent"
x = "{http://schemas.microsoft.com/winfx/2006/xaml}"
types = {"Grid": "Microsoft.UI.Xaml.Controls.Grid", "Button": "Microsoft.UI.Xaml.Controls.Button", "ContentControl": "Microsoft.UI.Xaml.Controls.ContentControl",
         "ProgressRing": "Microsoft.UI.Xaml.Controls.ProgressRing", "TextBox": "Microsoft.UI.Xaml.Controls.TextBox", "ListView": "Microsoft.UI.Xaml.Controls.ListView",
         "ColumnDefinition": "Microsoft.UI.Xaml.Controls.ColumnDefinition", "StackPanel": "Microsoft.UI.Xaml.Controls.StackPanel"}

stubs = []
for xaml in sorted(app.rglob("*.xaml")):
    if "Themes" in xaml.parts or "obj" in xaml.parts or "bin" in xaml.parts:
        continue
    root = ET.parse(xaml).getroot()
    cls = root.get(f"{x}Class")
    if not cls:
        continue
    namespace, name = cls.rsplit(".", 1)
    fields = []
    for element in root.iter():
        field = element.get(f"{x}Name")
        if not field:
            continue
        tag = element.tag.split("}")[-1]
        prefix = element.tag.split("}")[0].lstrip("{")
        kind = f"{namespace.split('.')[0]}.Views.{tag}" if prefix.startswith("using:SeyaliAgent.Views") else types.get(tag, f"Microsoft.UI.Xaml.Controls.{tag}")
        fields.append(f"    internal {kind} {field} = null!;")
    stubs.append(f"namespace {namespace} {{ partial class {name} {{\n    private void InitializeComponent() {{ }}\n" + "\n".join(fields) + "\n} }")

with tempfile.TemporaryDirectory(prefix="seyali-app-check-") as work:
    folder = pathlib.Path(work)
    (folder / "XamlStubs.cs").write_text("#pragma warning disable CS0169, CS0649, IDE0051\n" + "\n".join(stubs))
    project = (app / "SeyaliAgent.csproj").read_text()
    project = project.replace("<UseWinUI>true</UseWinUI>", "<UseWinUI>true</UseWinUI>\n    <EnableDefaultPageItems>false</EnableDefaultPageItems>\n    <EnableDefaultApplicationDefinition>false</EnableDefaultApplicationDefinition>\n    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>\n    <EnableWindowsTargeting>true</EnableWindowsTargeting>\n    <ApplicationManifest></ApplicationManifest>\n    <ApplicationIcon></ApplicationIcon>")
    project = project.replace("..\\SeyaliCore\\", str(app.parent / "SeyaliCore") + "/").replace("..\\SeyaliCore.ViewModels\\", str(app.parent / "SeyaliCore.ViewModels") + "/")
    sources = "\n".join(f'    <Compile Include="{path}" />' for path in sorted(app.rglob("*.cs")) if "obj" not in path.parts and "bin" not in path.parts)
    project = project.replace("</Project>", f"  <ItemGroup>\n{sources}\n    <Compile Include=\"XamlStubs.cs\" />\n  </ItemGroup>\n</Project>")
    project = re.sub(r"<Content Include=.*?/>", "", project)
    project = project.replace("<WindowsAppSDKSelfContained>true</WindowsAppSDKSelfContained>", "<WindowsAppSDKSelfContained>false</WindowsAppSDKSelfContained>")
    project = project.replace("<SelfContained>true</SelfContained>", "<SelfContained>false</SelfContained>")
    (folder / "SeyaliAgent.csproj").write_text(project)
    (folder / "Directory.Build.props").write_text((app.parent / "Directory.Build.props").read_text())
    (folder / "global.json").write_text((app.parent.parent / "global.json").read_text())
    result = subprocess.run(["dotnet", "build", "-t:Compile", "-p:Platform=x64", "-v", "q", "-nologo"], cwd=folder, capture_output=True, text=True)
    output = result.stdout + result.stderr
    lines = sorted({line.replace(str(folder), "<check>") for line in output.splitlines() if " error " in line or " warning " in line})
    print("\n".join(lines) if lines else "Compiled every C# file of SeyaliAgent (XAML markup not checked).")
    sys.exit(result.returncode)
