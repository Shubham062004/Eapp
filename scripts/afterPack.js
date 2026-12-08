const path = require('path');

/**
 * Stamps the Coding Gita icon, product name, and version metadata directly
 * onto the packaged Windows executable without requiring winCodeSign symlinks.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const { rcedit } = await import('rcedit');
  const exeName = `${context.packager.appInfo.productFilename}.exe`;
  const exePath = path.join(context.appOutDir, exeName);
  const iconPath = path.resolve(__dirname, '..', 'assets', 'icon.ico');
  const version = context.packager.appInfo.version || '1.1.1';
  const productName = context.packager.appInfo.productName || 'Coding Gita Exam Portal';

  await rcedit(exePath, {
    icon: iconPath,
    'file-version': version,
    'product-version': version,
    'version-string': {
      ProductName: productName,
      FileDescription: productName,
      CompanyName: 'Coding Gita',
      OriginalFilename: exeName,
    },
  });
};
