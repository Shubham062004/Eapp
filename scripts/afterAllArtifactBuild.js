const fs = require('fs');
const path = require('path');

/**
 * Maps versioned electron-builder artifacts to stable unversioned release asset
 * filenames so GitHub `/releases/latest/download/<filename>` links remain valid
 * across future releases without breaking versioned artifact output.
 */
function resolveStableAliasName(filePath) {
  const base = path.basename(filePath);
  if (/^Coding-Gita-Exam-Portal-Setup-.+\.exe$/i.test(base)) {
    return 'Coding-Gita-Exam-Portal-Setup.exe';
  }
  if (/^Coding-Gita-Exam-Portal-.+-universal\.dmg$/i.test(base)) {
    return 'Coding-Gita-Exam-Portal.dmg';
  }
  if (/^Coding-Gita-Exam-Portal-.+-(?:x86_64|x64)\.AppImage$/i.test(base)) {
    return 'Coding-Gita-Exam-Portal-x64.AppImage';
  }
  if (/^Coding-Gita-Exam-Portal-.+-(?:amd64|x64)\.deb$/i.test(base)) {
    return 'Coding-Gita-Exam-Portal-amd64.deb';
  }
  return null;
}

exports.resolveStableAliasName = resolveStableAliasName;

exports.default = async function afterAllArtifactBuild(buildResult) {
  const artifacts = Array.isArray(buildResult?.artifactPaths) ? buildResult.artifactPaths : [];
  const created = [];

  for (const artifactPath of artifacts) {
    const aliasName = resolveStableAliasName(artifactPath);
    if (!aliasName || !fs.existsSync(artifactPath)) continue;

    const destPath = path.join(path.dirname(artifactPath), aliasName);
    if (path.resolve(artifactPath) !== path.resolve(destPath)) {
      fs.copyFileSync(artifactPath, destPath);
      created.push(destPath);
    }
  }

  return created;
};
