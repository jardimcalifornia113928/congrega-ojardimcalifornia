# Abre o Arranjo de Oradores para lembrar das confirmações da semana.
# Chamado pela tarefa agendada do Windows toda segunda-feira às 09:00.
# Também pode ser executado à mão: .\scripts\abrir-confirmacoes-oradores.ps1

$ErrorActionPreference = 'Stop'
$appDir = 'E:\app\Jardim-california'
$url = 'http://localhost:3000/?tab=speakers'

function Test-App {
  try {
    $probe = Invoke-WebRequest -Uri 'http://localhost:3000' -UseBasicParsing -TimeoutSec 5
    return $probe.StatusCode -eq 200
  } catch {
    return $false
  }
}

# Se o app não estiver de pé, sobe o servidor antes de abrir a tela.
if (-not (Test-App)) {
  $prodBuild = Join-Path $appDir '.next-prod'
  if (Test-Path $prodBuild) {
    Start-Process -FilePath 'cmd.exe' `
      -ArgumentList '/c', "cd /d $appDir && set NEXT_DIST_DIR=.next-prod && npx next start -p 3000" `
      -WindowStyle Hidden
  } else {
    Start-Process -FilePath 'cmd.exe' `
      -ArgumentList '/c', "cd /d $appDir && npm run dev -- -p 3000" `
      -WindowStyle Hidden
  }

  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 2
    if (Test-App) { break }
  }
}

Start-Process $url
