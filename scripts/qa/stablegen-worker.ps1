param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('Bootstrap','Assets','ShapeAssets','FixWorker','ServerA','ServerB','Surface','SurfaceB','PrepareA','TextureA','ResumeA','Shape','PrepareB','TextureB','RenderOriginal','RenderA','RenderB')]
  [string]$Action,
  [string]$Root = 'C:\flotte\lisa-stablegen-20261018',
  [string]$ComfySource = 'D:\DEV\ComfyUI',
  [switch]$Detach
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force "$Root\home\temp","$Root\logs","$Root\input","$Root\output" | Out-Null
if ($Detach) {
  $line = "pwsh.exe -NoProfile -File `"$PSCommandPath`" -Action $Action -Root `"$Root`" -ComfySource `"$ComfySource`""
  Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$line} |
    Select-Object ProcessId,ReturnValue | ConvertTo-Json
  return
}
$env:HOME = "$Root\home"
$env:USERPROFILE = "$Root\home"
$env:APPDATA = "$Root\home\AppData\Roaming"
$env:LOCALAPPDATA = "$Root\home\AppData\Local"
$env:TEMP = "$Root\home\temp"
$env:TMP = $env:TEMP
$env:HF_HOME = "$Root\home\huggingface"
$env:XDG_CACHE_HOME = "$Root\home\cache"
$env:LISA_STABLEGEN_ROOT = $Root
$env:LISA_COMFY_SOURCE = $ComfySource
$env:LISA_STABLEGEN_MODELS_DIR = "$Root\comfy\models"
$env:LISA_STABLEGEN_FLASH_ATTENTION = '1'
$env:BLENDER_USER_CONFIG = "$Root\home\blender\config"
$env:BLENDER_USER_SCRIPTS = "$Root\home\blender\scripts"
$env:PYTHONUNBUFFERED = '1'
$env:PYTHONUTF8 = '1'
$env:PATH = "$Root\venv\Scripts;" + $env:PATH
$blender = "$Root\blender-4.5.3-windows-x64\blender.exe"
$python = "$Root\venv\Scripts\python.exe"
Start-Transcript -Path "$Root\logs\job-$Action.txt" -Force
try {
  if ($Action -eq 'Bootstrap') {
    foreach ($name in @('stablegen-setup.py','stablegen-shape-assets.py','stablegen-fix-worker.py','stablegen-fix-attention.py','stablegen-surface.py','stablegen-run.py','stablegen-render.py','stablegen-measure.py','stablegen-judge.py')) {
      if ($PSScriptRoot -ne $Root) { Copy-Item "$PSScriptRoot\$name" "$Root\$name" }
    }
    & curl.exe -fL --retry 3 -o "$Root\blender-4.5.3-windows-x64.zip" https://download.blender.org/release/Blender4.5/blender-4.5.3-windows-x64.zip
    if ($LASTEXITCODE) { throw 'Téléchargement Blender échoué' }
    Expand-Archive "$Root\blender-4.5.3-windows-x64.zip" $Root -Force
    & curl.exe -fL --retry 3 -o "$Root\StableGen.zip" https://github.com/sakalond/StableGen/releases/download/v0.3.1/StableGen.zip
    if ($LASTEXITCODE) { throw 'Téléchargement StableGen échoué' }
    $addon = "$Root\home\blender\scripts\addons\stablegen"
    Expand-Archive "$Root\StableGen.zip" $addon -Force
    $bpython = "$Root\blender-4.5.3-windows-x64\4.5\python\bin\python.exe"
    & $bpython -m ensurepip
    & $bpython -m pip install --no-index --no-deps --find-links "$addon\wheels" --target "$Root\home\blender\deps" websocket-client websockets imageio pillow opencv-python-headless trimesh fast-simplification imageio-ffmpeg
    if ($LASTEXITCODE) { throw 'Dépendances Blender échouées' }
    Copy-Item "$addon\raycast.osl","$addon\feather.osl" "$addon\texturing\"
  } elseif ($Action -eq 'Assets') {
    & "$ComfySource\venv\Scripts\python.exe" "$Root\stablegen-setup.py"
  } elseif ($Action -eq 'ShapeAssets') {
    & $python "$Root\stablegen-shape-assets.py"
  } elseif ($Action -eq 'FixWorker') {
    & $python "$Root\stablegen-fix-worker.py"
    if ($LASTEXITCODE) { throw 'Correction des chemins échouée' }
    & $python "$Root\stablegen-fix-attention.py"
  } elseif ($Action -in @('ServerA','ServerB')) {
    $letter = $Action.Substring(6)
    $base = "$Root\comfy-$letter"
    foreach ($dir in @('custom_nodes','user','input','output','temp')) { New-Item -ItemType Directory -Force "$base\$dir" | Out-Null }
    $nodes = @('ComfyUI_IPAdapter_plus')
    if ($letter -eq 'B') { $nodes += @('ComfyUI-TRELLIS2','ComfyUI-GeometryPack') }
    foreach ($node in $nodes) {
      if (!(Test-Path "$base\custom_nodes\$node")) { New-Item -ItemType Junction -Path "$base\custom_nodes\$node" -Target "$Root\comfy\custom_nodes\$node" | Out-Null }
    }
    Copy-Item "$ComfySource\custom_nodes\websocket_image_save.py" "$base\custom_nodes\websocket_image_save.py"
    $port = if ($letter -eq 'A') { 8199 } else { 8201 }
    $database = 'sqlite:///' + ($base.Replace('\','/')) + '/user/comfyui.db'
    & $python "$ComfySource\main.py" --listen 127.0.0.1 --port $port --base-directory $base --models-directory "$Root\comfy\models" --cuda-device 1 --user-directory "$base\user" --input-directory "$base\input" --output-directory "$base\output" --temp-directory "$base\temp" --database-url $database --disable-auto-launch --use-pytorch-cross-attention
  } elseif ($Action -eq 'Surface') {
    & $python "$Root\stablegen-surface.py"
  } elseif ($Action -eq 'SurfaceB') {
    & $python "$Root\stablegen-surface.py" --case B
  } elseif ($Action.StartsWith('Render')) {
    $case = $Action.Substring(6)
    $glb = if ($case -eq 'Original') { "$Root\input\original.glb" } else { "$Root\output\$case\lisa-$case.glb" }
    & $blender -b --factory-startup --python-exit-code 7 -P "$Root\stablegen-render.py" -- --glb $glb --out "$Root\output\$case-renders"
  } else {
    $stage = if ($Action.StartsWith('Prepare')) { 'prepare' } elseif ($Action -eq 'Shape') { 'shape' } else { 'texture' }
    $case = if ($Action.EndsWith('A')) { 'A' } else { 'B' }
    $extra = @()
    if ($Action -eq 'ResumeA') { $extra += '--reuse-images' }
    if ($Action -eq 'PrepareB') { $extra += @('--source',"$Root\input\B-surface.glb") }
    & $blender -b --factory-startup --online-mode --python-exit-code 7 -P "$Root\stablegen-run.py" -- --stage $stage --name $case @extra
  }
  if ($LASTEXITCODE) { throw "Code sortie $LASTEXITCODE" }
  'OK' | Set-Content "$Root\logs\job-$Action.done" -Encoding ascii
} catch {
  $_ | Out-String | Write-Output
  'FAILED' | Set-Content "$Root\logs\job-$Action.done" -Encoding ascii
  exit 1
} finally {
  Stop-Transcript
}
