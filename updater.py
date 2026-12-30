import json
import os
import re
import shutil
import sys
import urllib.parse
import urllib.request
import zipfile


class GitHubUpdater:
    USER_AGENT = 'Tonys-OpenSurv-Manager-Updater'

    def __init__(self, repo_owner, repo_name, current_version, base_dir=None):
        self.repo_owner = repo_owner
        self.repo_name = repo_name
        self.current_version = current_version
        self.base_dir = os.path.abspath(base_dir) if base_dir else os.path.dirname(os.path.abspath(__file__))
        self.api_url = f"https://api.github.com/repos/{repo_owner}/{repo_name}/releases/latest"

    def is_valid_download_url(self, url):
        """Verify that a download URL belongs to this repository on GitHub."""
        if not isinstance(url, str) or not url:
            return False
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme != 'https':
            return False

        host = (parsed.hostname or '').lower()
        path_lower = parsed.path.lower()
        repo_slug = f"{self.repo_owner}/{self.repo_name}".lower()

        if host == 'api.github.com':
            return path_lower.startswith(f"/repos/{repo_slug}/")
        if host in ('github.com', 'codeload.github.com'):
            return path_lower.startswith(f"/{repo_slug}/")
        return False

    def check_for_updates(self):
        """
        Check for updates on GitHub.
        Returns:
            dict with update_available, current_version, latest_version, release_notes, download_url (or error)
        """
        try:
            req = urllib.request.Request(self.api_url)
            req.add_header('User-Agent', self.USER_AGENT)
            req.add_header('Accept', 'application/vnd.github+json')

            with urllib.request.urlopen(req, timeout=10) as response:
                if response.status != 200:
                    return {
                        'update_available': False,
                        'current_version': self.current_version,
                        'error': f"GitHub API returned {response.status}"
                    }

                data = json.loads(response.read().decode('utf-8'))
                latest_tag = data.get('tag_name', '').lstrip('v')
                download_url = data.get('zipball_url')
                is_newer = self._compare_versions(latest_tag, self.current_version) > 0

                # Return download_url even when up-to-date so "Reinstall" works
                return {
                    'update_available': is_newer,
                    'current_version': self.current_version,
                    'latest_version': latest_tag,
                    'release_notes': data.get('body', ''),
                    'download_url': download_url
                }
        except Exception as e:
            return {
                'update_available': False,
                'current_version': self.current_version,
                'error': str(e)
            }

    def _compare_versions(self, v1, v2):
        """
        Compare two version strings (v1 and v2).
        Returns:
            1 if v1 > v2
            -1 if v1 < v2
            0 if v1 == v2 or unparseable
        """
        def normalize(v):
            if not v:
                return []
            # Strip leading 'v' and any pre-release/build suffix (e.g., '-beta', '+build')
            core = re.split(r'[-+]', str(v).strip().lstrip('vV'), maxsplit=1)[0]
            parts = [int(x) for x in re.findall(r'\d+', core)]
            return parts

        parts1 = normalize(v1)
        parts2 = normalize(v2)

        if not parts1 or not parts2:
            return 0

        max_len = max(len(parts1), len(parts2))
        parts1.extend([0] * (max_len - len(parts1)))
        parts2.extend([0] * (max_len - len(parts2)))

        if parts1 > parts2:
            return 1
        if parts1 < parts2:
            return -1
        return 0

    def download_update(self, url, target_path):
        """Download the update archive from an official GitHub URL."""
        if not self.is_valid_download_url(url):
            print(f"Blocked untrusted update URL: {url}")
            return False

        tmp_path = f"{target_path}.tmp"
        try:
            print(f"Downloading update from {url}...")
            req = urllib.request.Request(url)
            req.add_header('User-Agent', self.USER_AGENT)

            with urllib.request.urlopen(req, timeout=60) as response, open(tmp_path, 'wb') as out_file:
                shutil.copyfileobj(response, out_file)

            if not zipfile.is_zipfile(tmp_path):
                raise ValueError("Downloaded file is not a valid ZIP archive")

            os.replace(tmp_path, target_path)
            return True
        except Exception as e:
            print(f"Download failed: {e}")
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
            return False

    def create_update_script(self, zip_path):
        """Create a platform-specific update script."""
        abs_zip_path = os.path.abspath(zip_path)
        if os.name == 'nt':
            return self._create_windows_script(abs_zip_path)
        return self._create_linux_script(abs_zip_path)

    def _write_extractor_script(self, extractor_path, script_name, zip_path, is_windows):
        """Generate the Python extractor script with Zip Slip protection."""
        zip_path_json = json.dumps(zip_path)
        base_dir_json = json.dumps(self.base_dir)
        script_name_json = json.dumps(script_name)
        python_exe_json = json.dumps(sys.executable)

        if is_windows:
            restart_block = f"""
        bat_path = os.path.join(BASE_DIR, "run_windows.bat")
        if os.path.exists(bat_path):
            subprocess.Popen(["cmd", "/c", "start", "", bat_path], cwd=BASE_DIR)
        else:
            subprocess.Popen([{python_exe_json}, os.path.join(BASE_DIR, "server.py")], cwd=BASE_DIR)
"""
            failure_block = '        input("Press Enter to exit...")'
        else:
            restart_block = f"""
        ubuntu_script = os.path.join(BASE_DIR, "start_ubuntu_25.sh")
        if os.path.exists(ubuntu_script):
            os.chmod(ubuntu_script, 0o755)
            subprocess.Popen(["/bin/bash", ubuntu_script], cwd=BASE_DIR, start_new_session=True)
        else:
            subprocess.Popen([{python_exe_json}, os.path.join(BASE_DIR, "server.py")], cwd=BASE_DIR, start_new_session=True)
"""
            failure_block = '        pass'

        extractor_code = f"""import os
import shutil
import subprocess
import sys
import time
import zipfile

BASE_DIR = {base_dir_json}
ZIP_PATH = {zip_path_json}
SCRIPT_NAME = {script_name_json}


def safe_extract(zip_ref, dest_dir):
    real_dest = os.path.realpath(dest_dir)
    for member in zip_ref.infolist():
        target = os.path.realpath(os.path.join(dest_dir, member.filename))
        if target != real_dest and not target.startswith(real_dest + os.sep):
            raise ValueError(f"Unsafe path in update archive: {{member.filename}}")
    zip_ref.extractall(dest_dir)


def extract_and_move(zip_path):
    print(f"Extracting {{zip_path}}...")
    temp_dir = os.path.join(BASE_DIR, "update_temp")
    try:
        if os.path.exists(temp_dir):
            shutil.rmtree(temp_dir)
        os.makedirs(temp_dir)

        with zipfile.ZipFile(zip_path, 'r') as zip_ref:
            safe_extract(zip_ref, temp_dir)

        content_root = temp_dir
        items = os.listdir(temp_dir)
        if len(items) == 1 and os.path.isdir(os.path.join(temp_dir, items[0])):
            content_root = os.path.join(temp_dir, items[0])

        print(f"Installing files from {{content_root}}...")
        excluded = {{
            os.path.basename(__file__),
            SCRIPT_NAME,
            "update_temp",
            os.path.basename(zip_path),
        }}

        for item in os.listdir(content_root):
            if item in excluded:
                continue

            src = os.path.join(content_root, item)
            dst = os.path.join(BASE_DIR, item)

            if os.path.isdir(src):
                shutil.copytree(src, dst, dirs_exist_ok=True)
            else:
                shutil.copy2(src, dst)

        print("Update installed successfully.")
        return True
    except Exception as e:
        print(f"Error installing update: {{e}}")
        return False


if __name__ == "__main__":
    time.sleep(2)
    if extract_and_move(ZIP_PATH):
        print("Cleaning up...")
        try:
            if os.path.exists(ZIP_PATH):
                os.remove(ZIP_PATH)
            temp_dir = os.path.join(BASE_DIR, "update_temp")
            if os.path.exists(temp_dir):
                shutil.rmtree(temp_dir)
        except OSError:
            pass

        print("Restarting server...")
{restart_block}
    else:
        print("Update failed.")
{failure_block}
"""
        with open(extractor_path, 'w', encoding='utf-8') as f:
            f.write(extractor_code)

    def _create_windows_script(self, zip_path):
        script_name = "update_install.bat"
        script_path = os.path.join(self.base_dir, script_name)
        extractor_path = os.path.join(self.base_dir, "extract_update.py")

        self._write_extractor_script(extractor_path, script_name, zip_path, is_windows=True)

        with open(script_path, 'w', encoding='utf-8') as f:
            f.write(
                "@echo off\n"
                "echo Waiting for application to close...\n"
                "timeout /t 3 /nobreak >nul\n"
                "echo Starting update process...\n"
                f'"{sys.executable}" "{extractor_path}"\n'
            )

        return script_path

    def _create_linux_script(self, zip_path):
        script_name = "update_install.sh"
        script_path = os.path.join(self.base_dir, script_name)
        extractor_path = os.path.join(self.base_dir, "extract_update.py")

        self._write_extractor_script(extractor_path, script_name, zip_path, is_windows=False)

        with open(script_path, 'w', encoding='utf-8') as f:
            f.write(
                "#!/bin/bash\n"
                'echo "Waiting for application to close..."\n'
                "sleep 3\n"
                'echo "Starting update process..."\n'
                f'"{sys.executable}" "{extractor_path}"\n'
            )

        os.chmod(script_path, 0o755)
        return script_path
