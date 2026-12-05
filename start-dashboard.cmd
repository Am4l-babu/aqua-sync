@echo off
rem Start the AquaSync dashboard and open it in the browser.
rem Double-click this file. Leave the window open; close it to stop the server.
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo Python was not found. Install Python 3.12 from python.org, tick
  echo "Add python.exe to PATH" in the installer, then double-click this again.
  pause
  exit /b 1
)

python -c "import fastapi, uvicorn" >nul 2>nul
if errorlevel 1 (
  echo The server needs its Python packages. Install them once with:
  echo.
  echo     python -m pip install -r backend\requirements.txt
  echo.
  echo then double-click this file again.
  pause
  exit /b 1
)

echo Starting the AquaSync dashboard at http://localhost:8000/
echo Your browser will open in a few seconds. Leave this window open while you
echo use the dashboard; close it to stop the server.
echo.
rem Set AQUASYNC_NO_BROWSER=1 to start the server without opening a browser.
rem Set AQUASYNC_SERIAL_PORT=COM3 (your port) to show a sense node plugged in over USB.
if not defined AQUASYNC_NO_BROWSER start "" /b cmd /c "timeout /t 5 /nobreak >nul & start "" http://localhost:8000/"
python -m uvicorn aquasync.api.main:app --port 8000 --app-dir backend

echo.
echo The server stopped. If the message above says the address is already in use,
echo the dashboard is probably running in another window: open http://localhost:8000/
pause
