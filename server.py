#!/usr/bin/env python3
"""
Tonys OpenSurv Manager 2.1 - Backend Server
Provides API endpoints for managing monitor1.yml and restarting OpenSurv
"""

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
import hashlib
import json
import logging
import os
import shutil
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import time
import uuid

from updater import GitHubUpdater

VERSION = "2.1"
PROGRAM_NAME = f"Tonys OpenSurv Manager {VERSION}"
REPO_OWNER = "BigTonyTones"
REPO_NAME = "Tonys-OpenSurv-Gui-Editor"
OPENSURV_PRO_REPO_URL = "https://github.com/BigTonyTones/OpenSurvPro"
OPENSURV_PRO_PORT = 5000

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE_DIR, 'web')
BACKUP_DIR = os.path.join(BASE_DIR, 'backups')
SCREENSHOT_DIR = os.path.join(BASE_DIR, 'screenshots')
SETTINGS_FILE = os.path.join(BASE_DIR, 'gui_settings.json')
BIN_DIR = os.path.join(BASE_DIR, 'bin')

if os.name == 'posix':
    CONFIG_FILE = '/etc/opensurv/monitor1.yml'
else:
    CONFIG_FILE = os.path.join(BASE_DIR, 'config', 'monitor1.yml')

DEFAULT_SETTINGS = {
    'port': 6453
}

MAX_EXTERNAL_FILE_BYTES = 5 * 1024 * 1024  # 5 MB safety cap for YAML import


def check_root():
    """Check if the program is running with root privileges on Linux."""
    if os.name == 'posix' and os.geteuid() != 0:
        print('=' * 60)
        print(f'ERROR: {PROGRAM_NAME} must be run as root (sudo)')
        print('=' * 60)
        print('Please run with: sudo python3 server.py')
        print('=' * 60)
        sys.exit(1)


def check_ffmpeg():
    """Check if ffmpeg is available on Windows and offer to download it."""
    if os.name != 'nt':
        return

    local_ffmpeg = os.path.join(BIN_DIR, 'ffmpeg.exe')
    if shutil.which('ffmpeg') or os.path.exists(local_ffmpeg):
        return

    print('=' * 60)
    print(f'{PROGRAM_NAME} - FFmpeg Check')
    print('=' * 60)
    print('FFmpeg is missing. It is required for screenshot capture.')
    print('Download source: https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip')
    print('=' * 60)

    confirm = input('\nWould you like to download FFmpeg from the official source now? (y/n): ').strip().lower()
    if confirm != 'y':
        print('Skipping FFmpeg download. Screenshot features may not work.')
        return

    print('Downloading FFmpeg (this may take a minute)...')
    zip_path = os.path.join(BASE_DIR, 'ffmpeg.zip')
    try:
        import urllib.request
        import zipfile

        url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
        print(f"Downloading from {url}...")
        urllib.request.urlretrieve(url, zip_path)

        print('Extracting...')
        with zipfile.ZipFile(zip_path, 'r') as zip_ref:
            ffmpeg_file = next((f for f in zip_ref.namelist() if f.endswith('bin/ffmpeg.exe')), None)

            if ffmpeg_file:
                os.makedirs(BIN_DIR, exist_ok=True)
                with zip_ref.open(ffmpeg_file) as source, open(local_ffmpeg, 'wb') as target:
                    shutil.copyfileobj(source, target)
                print('FFmpeg installed successfully to bin/ folder!')
            else:
                print('Error: Could not find ffmpeg.exe in the downloaded archive.')
    except Exception as e:
        print(f'Error downloading/installing FFmpeg: {e}')
    finally:
        if os.path.exists(zip_path):
            try:
                os.remove(zip_path)
            except OSError:
                pass


def install_requirements():
    """Automatically install required packages if not present, with confirmation."""
    required_packages = {
        'flask': 'Flask>=3.0.0',
        'flask_cors': 'Flask-CORS>=4.0.0',
        'yaml': 'PyYAML>=6.0.1'
    }

    missing_packages = []
    for module_name, package_spec in required_packages.items():
        try:
            __import__(module_name)
        except ImportError:
            missing_packages.append(package_spec)

    if not missing_packages:
        return

    print('=' * 60)
    print(f'{PROGRAM_NAME} - Dependency Check')
    print('=' * 60)
    print('The following packages are missing:')
    for package in missing_packages:
        print(f' - {package}')
    print('=' * 60)

    confirm = input('\nWould you like to install these dependencies now? (y/n): ').strip().lower()
    if confirm != 'y':
        print('Installation cancelled. The program may not function correctly.')
        if os.name == 'posix':
            print('Tip: You might need to run: sudo pip install flask flask-cors pyyaml')
        return

    installed_count = 0
    for package in missing_packages:
        print(f'Installing {package}...')
        base_cmd = [sys.executable, '-m', 'pip', 'install', package]
        try:
            if os.name == 'posix':
                result = subprocess.run(base_cmd + ['--break-system-packages'])
                if result.returncode != 0:
                    subprocess.check_call(base_cmd)
            else:
                subprocess.check_call(base_cmd)
            installed_count += 1
        except Exception as e:
            print(f'Error installing {package}: {e}')

    if installed_count > 0:
        print('=' * 60)
        print('Dependencies installed. Restarting server...')
        print('=' * 60)
        os.execv(sys.executable, [sys.executable] + sys.argv)


# Perform interactive startup checks only when executed directly
if __name__ == '__main__':
    if os.name == 'posix':
        check_root()
    install_requirements()
    check_ffmpeg()

# Import dependencies AFTER check/installation
try:
    from flask import Flask, jsonify, request, send_from_directory
    from flask_cors import CORS
    import yaml
except ImportError as e:
    print(f"Critical Error: Failed to import dependencies: {e}")
    sys.exit(1)

app = Flask(__name__, static_folder=WEB_DIR)
CORS(app)

# Suppress development server warning noise
logging.getLogger('werkzeug').setLevel(logging.ERROR)
updater = GitHubUpdater(REPO_OWNER, REPO_NAME, VERSION, base_dir=BASE_DIR)

# Ensure backup directory exists
os.makedirs(BACKUP_DIR, exist_ok=True)


def _get_json_body():
    """Safely parse JSON body as a dict."""
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def _atomic_write_text(filepath, content):
    """Write text atomically to avoid corrupting files on crash/power loss."""
    parent_dir = os.path.dirname(os.path.abspath(filepath))
    os.makedirs(parent_dir, exist_ok=True)

    existing_mode = None
    if os.path.exists(filepath):
        try:
            existing_mode = os.stat(filepath).st_mode
        except OSError:
            pass

    fd, tmp_path = tempfile.mkstemp(prefix='.tmp_', dir=parent_dir)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        if existing_mode is not None:
            try:
                os.chmod(tmp_path, existing_mode)
            except OSError:
                pass
        os.replace(tmp_path, filepath)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


def _is_safe_stream_url(url):
    """Guard against CLI option injection or malformed URLs."""
    if not isinstance(url, str):
        return False
    cleaned = url.strip()
    if not cleaned or cleaned.startswith('-') or '\x00' in cleaned or '\n' in cleaned or '\r' in cleaned:
        return False
    return True


def load_settings():
    if os.path.exists(SETTINGS_FILE):
        try:
            with open(SETTINGS_FILE, 'r', encoding='utf-8') as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                return {**DEFAULT_SETTINGS, **loaded}
        except Exception:
            pass
    return dict(DEFAULT_SETTINGS)


def save_settings(settings):
    _atomic_write_text(SETTINGS_FILE, json.dumps(settings, indent=4))


def _unique_backup_path():
    """Generate a collision-free backup filename even on rapid consecutive saves."""
    timestamp = datetime.now().strftime('%Y%m%d_%H%M%S')
    candidate = os.path.join(BACKUP_DIR, f'monitor1_{timestamp}.yml')
    counter = 1
    while os.path.exists(candidate):
        candidate = os.path.join(BACKUP_DIR, f'monitor1_{timestamp}_{counter}.yml')
        counter += 1
    return candidate


@app.route('/')
def index():
    return send_from_directory(WEB_DIR, 'index.html')


@app.route('/<path:path>')
def serve_static(path):
    return send_from_directory(WEB_DIR, path)


@app.route('/api/config', methods=['GET'])
def get_config():
    try:
        if os.path.exists(CONFIG_FILE):
            with open(CONFIG_FILE, 'r', encoding='utf-8') as f:
                content = f.read()
            return jsonify({'success': True, 'content': content, 'path': os.path.abspath(CONFIG_FILE)})
        return jsonify({'success': False, 'error': 'Configuration file not found'}), 404
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/config', methods=['POST'])
def save_config():
    try:
        data = _get_json_body()
        content = data.get('content')
        if not isinstance(content, str) or not content.strip():
            return jsonify({'success': False, 'error': 'No content provided'}), 400

        # Validate YAML syntax before overwriting the live config
        try:
            yaml.safe_load(content)
        except yaml.YAMLError as ye:
            return jsonify({'success': False, 'error': f'Invalid YAML syntax: {ye}'}), 400

        config_dir = os.path.dirname(CONFIG_FILE)
        if config_dir and not os.path.exists(config_dir):
            os.makedirs(config_dir, exist_ok=True)

        if os.path.exists(CONFIG_FILE):
            os.makedirs(BACKUP_DIR, exist_ok=True)
            shutil.copy2(CONFIG_FILE, _unique_backup_path())

        _atomic_write_text(CONFIG_FILE, content)
        return jsonify({'success': True, 'message': 'Configuration saved successfully'})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/settings', methods=['GET'])
def get_settings():
    return jsonify({'success': True, 'settings': load_settings()})


@app.route('/api/settings', methods=['POST'])
def update_settings():
    try:
        data = _get_json_body()
        settings = load_settings()

        if 'port' in data:
            try:
                port = int(data['port'])
            except (TypeError, ValueError):
                return jsonify({'success': False, 'error': 'Port must be a valid integer'}), 400

            if not (1 <= port <= 65535):
                return jsonify({'success': False, 'error': 'Port must be between 1 and 65535'}), 400
            settings['port'] = port

        save_settings(settings)
        return jsonify({'success': True, 'message': 'Settings saved. Restart required for some changes.'})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/restart', methods=['POST'])
def restart_opensurv():
    try:
        if os.name == 'posix':
            cmd = ['systemctl', 'restart', 'lightdm.service']
            if os.geteuid() != 0:
                cmd = ['sudo'] + cmd
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
            if result.returncode == 0:
                return jsonify({'success': True, 'message': 'OpenSurv restarted successfully'})
            return jsonify({'success': False, 'error': f'Failed to restart: {result.stderr}'}), 500
        return jsonify({'success': False, 'error': 'Restart is only supported on Linux'}), 400
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/reboot', methods=['POST'])
def reboot_system():
    try:
        if os.name == 'posix':
            cmd = ['reboot'] if os.geteuid() == 0 else ['sudo', 'reboot']
            subprocess.Popen(cmd, shell=False)
            return jsonify({'success': True, 'message': 'System is rebooting...'})
        return jsonify({'success': False, 'error': 'Reboot is only supported on Linux'}), 400
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/screenshots/<path:filename>')
def serve_screenshot(filename):
    return send_from_directory(SCREENSHOT_DIR, filename, max_age=0)


def get_ffmpeg_command():
    """Get the correct ffmpeg command/path for the current system."""
    if os.name == 'nt':
        local_path = os.path.join(BIN_DIR, 'ffmpeg.exe')
        if os.path.exists(local_path):
            return local_path
    return 'ffmpeg'


def _screenshot_cache_name(filename, filepath):
    """Append file mtime query string so browsers immediately display newly captured thumbnails."""
    mtime_ms = int(os.path.getmtime(filepath) * 1000)
    return f"{filename}?t={mtime_ms}"


def _capture_single_screenshot(url, ffmpeg_cmd):
    """Capture a single frame safely via a temporary file to prevent stale-file false positives."""
    if not _is_safe_stream_url(url):
        return None

    url_hash = hashlib.md5(url.encode('utf-8')).hexdigest()
    filename = f"cam_{url_hash}.jpg"
    filepath = os.path.join(SCREENSHOT_DIR, filename)
    tmp_filepath = os.path.join(SCREENSHOT_DIR, f".tmp_{url_hash}_{uuid.uuid4().hex[:8]}.jpg")

    is_rtsp = url.lower().startswith(('rtsp://', 'rtsps://'))

    attempts = []
    if is_rtsp:
        attempts.append(('TCP', [
            ffmpeg_cmd, '-y', '-nostdin', '-loglevel', 'error',
            '-rtsp_transport', 'tcp',
            '-i', url,
            '-an', '-sn', '-dn',
            '-frames:v', '1',
            '-q:v', '5',
            tmp_filepath
        ]))
        attempts.append(('UDP', [
            ffmpeg_cmd, '-y', '-nostdin', '-loglevel', 'error',
            '-i', url,
            '-an', '-sn', '-dn',
            '-frames:v', '1',
            '-q:v', '5',
            tmp_filepath
        ]))
    else:
        attempts.append(('Direct', [
            ffmpeg_cmd, '-y', '-nostdin', '-loglevel', 'error',
            '-i', url,
            '-an', '-sn', '-dn',
            '-frames:v', '1',
            '-q:v', '5',
            tmp_filepath
        ]))

    try:
        for mode, cmd in attempts:
            if os.path.exists(tmp_filepath):
                try:
                    os.remove(tmp_filepath)
                except OSError:
                    pass

            try:
                result = subprocess.run(
                    cmd,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=15
                )
                if result.returncode == 0 and os.path.exists(tmp_filepath) and os.path.getsize(tmp_filepath) > 0:
                    os.replace(tmp_filepath, filepath)
                    return _screenshot_cache_name(filename, filepath)
            except (subprocess.TimeoutExpired, Exception) as e:
                print(f"{mode} capture failed for {url}: {e}")
        return None
    finally:
        if os.path.exists(tmp_filepath):
            try:
                os.remove(tmp_filepath)
            except OSError:
                pass


@app.route('/api/screenshots/capture', methods=['POST'])
def capture_screenshots():
    try:
        data = _get_json_body()
        streams = data.get('streams', [])

        if not isinstance(streams, list) or not streams:
            return jsonify({'success': False, 'error': 'No streams provided'}), 400

        os.makedirs(SCREENSHOT_DIR, exist_ok=True)
        ffmpeg_cmd = get_ffmpeg_command()

        # Deduplicate URLs while preserving order
        unique_urls = []
        seen = set()
        for stream in streams:
            if not isinstance(stream, dict):
                continue
            url = stream.get('url')
            if isinstance(url, str) and url and url not in seen:
                seen.add(url)
                unique_urls.append(url)

        results = {}
        if len(unique_urls) == 1:
            captured = _capture_single_screenshot(unique_urls[0], ffmpeg_cmd)
            if captured:
                results[unique_urls[0]] = captured
        elif unique_urls:
            max_workers = min(4, len(unique_urls))
            with ThreadPoolExecutor(max_workers=max_workers) as executor:
                future_map = {
                    executor.submit(_capture_single_screenshot, url, ffmpeg_cmd): url
                    for url in unique_urls
                }
                for future in as_completed(future_map):
                    url = future_map[future]
                    try:
                        captured = future.result()
                        if captured:
                            results[url] = captured
                    except Exception as e:
                        print(f"Screenshot worker error for {url}: {e}")

        return jsonify({'success': True, 'screenshots': results})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/screenshots/check', methods=['POST'])
def check_screenshots():
    try:
        data = _get_json_body()
        streams = data.get('streams', [])

        if not isinstance(streams, list) or not streams:
            return jsonify({'success': False, 'error': 'No streams provided'}), 400

        if not os.path.exists(SCREENSHOT_DIR):
            return jsonify({'success': True, 'screenshots': {}})

        results = {}
        for stream in streams:
            if not isinstance(stream, dict):
                continue
            url = stream.get('url')
            if not isinstance(url, str) or not url:
                continue

            url_hash = hashlib.md5(url.encode('utf-8')).hexdigest()
            filename = f"cam_{url_hash}.jpg"
            filepath = os.path.join(SCREENSHOT_DIR, filename)

            if os.path.exists(filepath) and os.path.getsize(filepath) > 0:
                results[url] = _screenshot_cache_name(filename, filepath)

        return jsonify({'success': True, 'screenshots': results})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/update/check', methods=['GET'])
def check_update():
    result = updater.check_for_updates()
    return jsonify(result)


def detect_opensurv_pro():
    """Detect whether Tonys OpenSurv Pro is installed and/or running on port 5000."""
    installed = False
    running = False
    pro_version = None

    # 1. Check standard OpenSurv Pro install paths on Linux (and parent directory of BASE_DIR)
    candidate_dirs = [
        '/home/opensurv/lib',
        os.path.dirname(BASE_DIR),
    ]

    for cand_dir in candidate_dirs:
        surv_py = os.path.join(cand_dir, 'surveillance.py')
        if os.path.isfile(surv_py):
            try:
                with open(surv_py, 'r', encoding='utf-8', errors='ignore') as f:
                    head = f.read(4096).lower()
                if 'opensurv pro' in head or 'opensurvpro' in head:
                    installed = True
                    ver_file = os.path.join(cand_dir, 'version.txt')
                    if os.path.isfile(ver_file):
                        try:
                            with open(ver_file, 'r', encoding='utf-8', errors='ignore') as vf:
                                pro_version = vf.read().strip() or None
                        except OSError:
                            pass
                    break
            except OSError:
                pass

    # 2. Check if local port 5000 is listening (fast local TCP check)
    try:
        with socket.create_connection(('127.0.0.1', OPENSURV_PRO_PORT), timeout=0.4):
            running = True
    except OSError:
        running = False

    # 3. If port 5000 is open but standard files weren't found, verify via lightweight HTTP check
    if running and not installed:
        try:
            import urllib.request
            req = urllib.request.Request(
                f'http://127.0.0.1:{OPENSURV_PRO_PORT}/',
                headers={'User-Agent': 'Tonys-OpenSurv-Manager'}
            )
            with urllib.request.urlopen(req, timeout=0.8) as resp:
                body = resp.read(8192).decode('utf-8', errors='ignore').lower()
                if 'opensurv pro' in body or 'opensurvpro' in body:
                    installed = True
        except Exception:
            pass

    return {
        'success': True,
        'installed': installed,
        'running': running if installed else False,
        'port': OPENSURV_PRO_PORT,
        'version': pro_version,
        'repo_url': OPENSURV_PRO_REPO_URL,
    }


@app.route('/api/opensurv-pro', methods=['GET'])
def get_opensurv_pro_status():
    return jsonify(detect_opensurv_pro())


@app.route('/api/update/perform', methods=['POST'])
def perform_update():
    try:
        data = _get_json_body()
        download_url = data.get('download_url')

        if not download_url:
            return jsonify({'success': False, 'error': 'No download URL provided'}), 400

        if not updater.is_valid_download_url(download_url):
            return jsonify({'success': False, 'error': 'Invalid or untrusted update download URL'}), 400

        zip_path = os.path.join(BASE_DIR, "update.zip")
        if updater.download_update(download_url, zip_path):
            script_path = updater.create_update_script(zip_path)

            if os.name == 'nt':
                subprocess.Popen(['cmd', '/c', 'start', '', script_path], cwd=BASE_DIR)
            else:
                subprocess.Popen(['/bin/bash', script_path], cwd=BASE_DIR, start_new_session=True)

            def exit_server():
                time.sleep(1)
                os._exit(0)

            Thread(target=exit_server, daemon=True).start()
            return jsonify({'success': True, 'message': 'Update started. Server is restarting...'})

        return jsonify({'success': False, 'error': 'Failed to download update'}), 500
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/backups', methods=['GET'])
def list_backups():
    try:
        backups = []
        if os.path.exists(BACKUP_DIR):
            for filename in sorted(os.listdir(BACKUP_DIR), reverse=True):
                if filename.endswith('.yml'):
                    filepath = os.path.join(BACKUP_DIR, filename)
                    try:
                        stat = os.stat(filepath)
                    except OSError:
                        continue
                    backups.append({
                        'filename': filename,
                        'size': stat.st_size,
                        'modified': datetime.fromtimestamp(stat.st_mtime).isoformat()
                    })
        return jsonify({'success': True, 'backups': backups})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/backups/<filename>', methods=['GET'])
def get_backup(filename):
    try:
        if not filename or '..' in filename or '/' in filename or '\\' in filename:
            return jsonify({'success': False, 'error': 'Invalid filename'}), 400

        real_backup_dir = os.path.realpath(BACKUP_DIR)
        filepath = os.path.realpath(os.path.join(BACKUP_DIR, filename))
        if not filepath.startswith(real_backup_dir + os.sep):
            return jsonify({'success': False, 'error': 'Invalid filename'}), 400

        if os.path.isfile(filepath):
            with open(filepath, 'r', encoding='utf-8') as f:
                content = f.read()
            return jsonify({'success': True, 'content': content})
        return jsonify({'success': False, 'error': 'Backup file not found'}), 404
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/validate', methods=['POST'])
def validate_config():
    try:
        data = _get_json_body()
        content = data.get('content')
        if not isinstance(content, str) or not content.strip():
            return jsonify({'success': False, 'error': 'No content provided'}), 400
        yaml.safe_load(content)
        return jsonify({'success': True, 'message': 'Configuration is valid'})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 400


@app.route('/api/files/list', methods=['POST'])
def list_directory():
    """List contents of a directory for the file browser."""
    data = _get_json_body()
    path = data.get('path') or '/etc/opensurv'

    # Normalize Windows drive root like "C:" -> "C:\\"
    if os.name == 'nt' and isinstance(path, str) and len(path) == 2 and path[1] == ':':
        path = path + '\\'

    # On Windows, fall back to BASE_DIR if the Linux default doesn't exist
    if os.name == 'nt' and not os.path.exists(path):
        path = BASE_DIR

    try:
        abs_path = os.path.abspath(path)
        items = []
        parent = os.path.dirname(abs_path)
        if parent != abs_path:
            items.append({
                'name': '..',
                'path': parent,
                'type': 'directory',
                'size': None
            })

        with os.scandir(abs_path) as entries:
            for entry in entries:
                if entry.name.startswith('.'):
                    continue
                try:
                    is_dir = entry.is_dir()
                    size = None if is_dir else entry.stat().st_size
                except OSError:
                    # Skip system/locked files or broken symlinks without failing the whole listing
                    continue

                items.append({
                    'name': entry.name,
                    'path': entry.path,
                    'type': 'directory' if is_dir else 'file',
                    'size': size
                })

        # Sort: '..' first, then directories, then files alphabetically
        items.sort(key=lambda x: (x['name'] != '..', x['type'] != 'directory', x['name'].lower()))

        return jsonify({
            'success': True,
            'currentPath': abs_path,
            'items': items,
            'platform': os.name
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/files/read', methods=['POST'])
def read_external_file():
    """Read contents of an external file for import."""
    data = _get_json_body()
    path = data.get('path')

    if not isinstance(path, str) or not path or not os.path.isfile(path):
        return jsonify({'success': False, 'error': 'Invalid file path'}), 400

    try:
        file_size = os.path.getsize(path)
        if file_size > MAX_EXTERNAL_FILE_BYTES:
            return jsonify({'success': False, 'error': 'File is too large to import (max 5 MB)'}), 400

        with open(path, 'r', encoding='utf-8') as f:
            content = f.read()
        return jsonify({
            'success': True,
            'content': content,
            'filename': os.path.basename(path)
        })
    except UnicodeDecodeError:
        return jsonify({'success': False, 'error': 'File is not valid UTF-8 text'}), 400
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/play-vlc', methods=['POST'])
def play_vlc():
    try:
        data = _get_json_body()
        url = data.get('url')
        if not _is_safe_stream_url(url):
            return jsonify({'success': False, 'error': 'Invalid or missing URL'}), 400

        url = url.strip()
        if os.name == 'nt':
            vlc_exe = shutil.which('vlc')
            if not vlc_exe:
                vlc_paths = [
                    r'C:\Program Files\VideoLAN\VLC\vlc.exe',
                    r'C:\Program Files (x86)\VideoLAN\VLC\vlc.exe'
                ]
                vlc_exe = next((p for p in vlc_paths if os.path.exists(p)), None)
            if not vlc_exe:
                return jsonify({'success': False, 'error': 'VLC not found'}), 404
            subprocess.Popen([vlc_exe, '--', url], shell=False)
        else:
            vlc_exe = shutil.which('vlc')
            if not vlc_exe:
                return jsonify({'success': False, 'error': 'VLC not found'}), 404
            subprocess.Popen([vlc_exe, '--', url], shell=False)

        return jsonify({'success': True, 'message': 'VLC launched successfully'})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/autostart', methods=['GET'])
def get_autostart():
    if os.name != 'posix':
        return jsonify({'success': False, 'error': 'Only supported on Linux'})
    service_path = '/etc/systemd/system/opensurv-gui.service'
    exists = os.path.exists(service_path)
    enabled = False
    if exists:
        result = subprocess.run(['systemctl', 'is-enabled', 'opensurv-gui.service'], capture_output=True, text=True)
        enabled = result.returncode == 0
    return jsonify({'success': True, 'exists': exists, 'enabled': enabled})


@app.route('/api/autostart', methods=['POST'])
def toggle_autostart():
    if os.name != 'posix':
        return jsonify({'success': False, 'error': 'Only supported on Linux'})
    data = _get_json_body()
    enable = bool(data.get('enable', False))
    script_path = os.path.abspath(__file__)
    working_dir = os.path.dirname(script_path)
    python_path = sys.executable

    service_content = f"""[Unit]
Description={PROGRAM_NAME}
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory={working_dir}
ExecStart="{python_path}" "{script_path}"
Restart=always

[Install]
WantedBy=multi-user.target
"""
    service_path = '/etc/systemd/system/opensurv-gui.service'
    is_root = os.geteuid() == 0
    sudo_prefix = [] if is_root else ['sudo']

    try:
        if enable:
            if is_root:
                _atomic_write_text(service_path, service_content)
            else:
                fd, temp_service = tempfile.mkstemp(prefix='opensurv-gui-', suffix='.service')
                try:
                    with os.fdopen(fd, 'w', encoding='utf-8') as f:
                        f.write(service_content)
                    subprocess.run(['sudo', 'mv', temp_service, service_path], check=True)
                finally:
                    if os.path.exists(temp_service):
                        try:
                            os.remove(temp_service)
                        except OSError:
                            pass
            subprocess.run(sudo_prefix + ['systemctl', 'daemon-reload'], check=True)
            subprocess.run(sudo_prefix + ['systemctl', 'enable', 'opensurv-gui.service'], check=True)
            subprocess.run(sudo_prefix + ['systemctl', 'start', 'opensurv-gui.service'], check=True)
        else:
            subprocess.run(sudo_prefix + ['systemctl', 'stop', 'opensurv-gui.service'], check=False)
            subprocess.run(sudo_prefix + ['systemctl', 'disable', 'opensurv-gui.service'], check=False)
            if os.path.exists(service_path):
                subprocess.run(sudo_prefix + ['rm', service_path], check=True)
            subprocess.run(sudo_prefix + ['systemctl', 'daemon-reload'], check=True)
        return jsonify({'success': True})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


if __name__ == '__main__':
    settings = load_settings()
    port = settings.get('port', DEFAULT_SETTINGS['port'])
    debug_mode = os.environ.get('FLASK_DEBUG') == '1'

    if not os.environ.get("WERKZEUG_RUN_MAIN"):
        print('=' * 60)
        print(f'{PROGRAM_NAME} - Backend Server')
        print('=' * 60)
        print(f'Configuration file: {os.path.abspath(CONFIG_FILE)}')
        print('=' * 60)
        print(f'Starting server on http://localhost:{port}')
        print('Press Ctrl+C to stop')
        print('=' * 60)

    if os.name == 'nt' and not os.environ.get("WERKZEUG_RUN_MAIN"):
        import webbrowser
        from threading import Timer
        Timer(1.5, lambda: webbrowser.open(f'http://localhost:{port}')).start()

    app.run(host='0.0.0.0', port=port, debug=debug_mode, threaded=True)
