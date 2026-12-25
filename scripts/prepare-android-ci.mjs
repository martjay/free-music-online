/**
 * 为 CI / 干净初始化的 `src-tauri/gen/android` 注入必需配置与发布签名：
 * 1. `--prepare`: 写入仅放行 127.0.0.1 / localhost 明文的 network_security_config.xml，
 *    挂载到 AndroidManifest.xml，并配置 app/build.gradle.kts release 签名。
 * 2. `--collect --version <ver> --out-dir <dir>`: 校验（或在未签名时补齐）签名并导出
 *    `FreeMusicOnline_<ver>.apk`。
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = path.join(root, 'src-tauri', 'gen', 'android');
const appDir = path.join(androidDir, 'app');
const manifestPath = path.join(appDir, 'src', 'main', 'AndroidManifest.xml');
const networkConfigPath = path.join(
    appDir,
    'src',
    'main',
    'res',
    'xml',
    'network_security_config.xml',
);
const appGradlePath = path.join(appDir, 'build.gradle.kts');
const propsPath = path.join(androidDir, 'keystore.properties');
const ciKeystoreDir = path.join(os.tmpdir(), 'anhe-android-ci');
const ciKeystorePath = path.join(ciKeystoreDir, 'release.p12');
const ciPassPath = path.join(ciKeystoreDir, 'release.pass');
const iconsAndroidDir = path.join(root, 'src-tauri', 'icons', 'android');

const NETWORK_SECURITY_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="true">127.0.0.1</domain>
        <domain includeSubdomains="true">localhost</domain>
    </domain-config>
</network-security-config>
`;

function parseArgs(argv) {
    const out = { prepare: false, collect: false, version: '', outDir: 'dist-apk' };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--prepare') out.prepare = true;
        else if (arg === '--collect') out.collect = true;
        else if (arg === '--version' && argv[i + 1]) out.version = argv[++i];
        else if (arg === '--out-dir' && argv[i + 1]) out.outDir = argv[++i];
    }
    return out;
}

const MIRROR_START = '// anhe-maven-mirrors-start';
const MIRROR_END = '// anhe-maven-mirrors-end';
const MIRROR_REPOS = [
    'maven { url = uri("https://maven-central.storage-download.googleapis.com/maven2/") }',
    'maven { url = uri("https://maven.aliyun.com/repository/gradle-plugin") }',
    'maven { url = uri("https://maven.aliyun.com/repository/google") }',
    'maven { url = uri("https://maven.aliyun.com/repository/public") }',
];

function applyGradleMirrors() {
    const buildSrcDir = path.join(androidDir, 'buildSrc');
    fs.mkdirSync(buildSrcDir, { recursive: true });
    const buildSrcSettings = path.join(buildSrcDir, 'settings.gradle');
    if (
        !fs.existsSync(buildSrcSettings) ||
        !fs.readFileSync(buildSrcSettings, 'utf8').includes(MIRROR_START)
    ) {
        const repos = MIRROR_REPOS.map((line) => `        ${line}`).join('\n');
        const existing = fs.existsSync(buildSrcSettings)
            ? fs.readFileSync(buildSrcSettings, 'utf8')
            : '';
        const header = `pluginManagement {
    repositories {
        ${MIRROR_START}
${repos}
        ${MIRROR_END}
        gradlePluginPortal()
        google()
        mavenCentral()
    }
}
`;
        fs.writeFileSync(
            buildSrcSettings,
            existing.includes('pluginManagement') ? existing : `${header}\n${existing}`,
            'utf8',
        );
        if (existing.includes('pluginManagement') && !existing.includes(MIRROR_START)) {
            const injected = existing.replace(
                /repositories\s*\{/,
                (match) => `${match}\n        ${MIRROR_START}\n${repos}\n        ${MIRROR_END}`,
            );
            fs.writeFileSync(buildSrcSettings, injected, 'utf8');
        }
    }

    const gradleFiles = [];
    const walk = (dir) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'build' || entry.name === '.gradle') continue;
                walk(full);
            } else if (entry.name.endsWith('.gradle') || entry.name.endsWith('.gradle.kts')) {
                gradleFiles.push(full);
            }
        }
    };
    walk(androidDir);
    for (const file of gradleFiles) {
        if (file === buildSrcSettings) continue;
        let text = fs.readFileSync(file, 'utf8');
        if (!text.includes('repositories') || text.includes(MIRROR_START)) continue;
        text = text.replace(/repositories\s*\{/g, (match) => {
            const repos = MIRROR_REPOS.map((line) => `        ${line}`).join('\n');
            return `${match}\n        ${MIRROR_START}\n${repos}\n        ${MIRROR_END}`;
        });
        fs.writeFileSync(file, text, 'utf8');
    }

    const propsPath = path.join(androidDir, 'gradle.properties');
    if (fs.existsSync(propsPath)) {
        let props = fs.readFileSync(propsPath, 'utf8');
        const extras = [
            'systemProp.org.gradle.internal.repository.max.tentatives=8',
            'systemProp.org.gradle.internal.repository.initial.backoff=2000',
        ];
        for (const line of extras) {
            if (!props.includes(line)) props = `${props.trimEnd()}\n${line}\n`;
        }
        fs.writeFileSync(propsPath, props, 'utf8');
    }
    console.log('[prepare-android-ci] gradle maven mirrors injected');
}

function syncAndroidIcons() {
    if (!fs.existsSync(iconsAndroidDir)) {
        throw new Error(`Android icons directory not found: ${iconsAndroidDir}`);
    }
    const resDir = path.join(appDir, 'src', 'main', 'res');
    let copied = 0;
    const walk = (src, dst) => {
        for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
            const from = path.join(src, entry.name);
            const to = path.join(dst, entry.name);
            if (entry.isDirectory()) {
                fs.mkdirSync(to, { recursive: true });
                walk(from, to);
            } else {
                fs.copyFileSync(from, to);
                copied++;
            }
        }
    };
    walk(iconsAndroidDir, resDir);
    console.log(`[prepare-android-ci] synced ${copied} android icon files into res/`);
}

function patchNetworkSecurityConfig() {
    fs.mkdirSync(path.dirname(networkConfigPath), { recursive: true });
    fs.writeFileSync(networkConfigPath, NETWORK_SECURITY_XML, 'utf8');

    if (!fs.existsSync(manifestPath)) {
        throw new Error(`AndroidManifest.xml not found: ${manifestPath}`);
    }
    let manifest = fs.readFileSync(manifestPath, 'utf8');
    const original = manifest;
    if (!manifest.includes('android.permission.REQUEST_INSTALL_PACKAGES')) {
        manifest = manifest.replace(
            '<uses-permission android:name="android.permission.INTERNET" />',
            '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />',
        );
    }
    if (!manifest.includes('android.permission.RECORD_AUDIO')) {
        manifest = manifest.replace(
            '<uses-permission android:name="android.permission.INTERNET" />',
            '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.RECORD_AUDIO" />\n    <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />',
        );
    }
    if (!manifest.includes('application/vnd.android.package-archive')) {
        if (!manifest.includes('<application')) {
            throw new Error('Could not find <application tag in AndroidManifest.xml');
        }
        manifest = manifest.replace(
            '<application',
            `<queries>
        <intent>
            <action android:name="android.intent.action.VIEW" />
            <data android:mimeType="application/vnd.android.package-archive" />
        </intent>
    </queries>
    <application`,
        );
    }
    if (!manifest.includes('android:networkSecurityConfig=')) {
        if (!manifest.includes('<application')) {
            throw new Error('Could not find <application tag in AndroidManifest.xml');
        }
        manifest = manifest.replace(
            '<application',
            '<application\n        android:networkSecurityConfig="@xml/network_security_config"',
        );
    }
    if (manifest !== original) {
        fs.writeFileSync(manifestPath, manifest, 'utf8');
    }
    console.log('[prepare-android-ci] network_security_config injected');
}

function ensureKeystore() {
    fs.mkdirSync(ciKeystoreDir, { recursive: true });
    const envB64 = process.env.ANDROID_KEYSTORE_BASE64?.trim();
    const envPass = process.env.ANDROID_KEYSTORE_PASSWORD?.trim();
    const envAlias = process.env.ANDROID_KEY_ALIAS?.trim() || 'upload';

    if (envB64 && envPass) {
        fs.writeFileSync(ciKeystorePath, Buffer.from(envB64, 'base64'));
        fs.writeFileSync(ciPassPath, envPass, 'utf8');
        return { keystore: ciKeystorePath, password: envPass, alias: envAlias };
    }

    if (process.env.CI) {
        throw new Error(
            'ANDROID_KEYSTORE_BASE64 and ANDROID_KEYSTORE_PASSWORD must be set in CI, ' +
                'otherwise each build gets a new random signing key and users must uninstall to upgrade.',
        );
    }

    let password = '';
    if (fs.existsSync(ciPassPath)) {
        password = fs.readFileSync(ciPassPath, 'utf8').trim();
    } else {
        password = crypto.randomBytes(18).toString('hex');
        fs.writeFileSync(ciPassPath, password, 'utf8');
    }

    if (!fs.existsSync(ciKeystorePath)) {
        const keytool = process.env.JAVA_HOME
            ? path.join(
                  process.env.JAVA_HOME,
                  'bin',
                  process.platform === 'win32' ? 'keytool.exe' : 'keytool',
              )
            : 'keytool';
        execFileSync(
            keytool,
            [
                '-genkeypair',
                '-keystore',
                ciKeystorePath,
                '-storetype',
                'PKCS12',
                '-keyalg',
                'RSA',
                '-keysize',
                '2048',
                '-validity',
                '10000',
                '-alias',
                envAlias,
                '-storepass',
                password,
                '-keypass',
                password,
                '-dname',
                'CN=Free Music Online, OU=CI, O=AnhePlayer, L=Local, ST=NA, C=CN',
            ],
            { stdio: 'inherit' },
        );
    }

    return { keystore: ciKeystorePath, password, alias: envAlias };
}

function writeKeystoreProperties(info) {
    const escapedPath = info.keystore.replace(/\\/g, '\\\\');
    const content = [
        `password=${info.password}`,
        `keyAlias=${info.alias}`,
        `storeFile=${escapedPath}`,
        '',
    ].join('\n');
    fs.writeFileSync(propsPath, content, 'utf8');
}

function patchAppGradle() {
    if (!fs.existsSync(appGradlePath)) {
        throw new Error(`app/build.gradle.kts not found: ${appGradlePath}`);
    }
    let text = fs.readFileSync(appGradlePath, 'utf8');
    if (text.includes('anhe-android-signing')) {
        return;
    }
    if (!text.includes('import java.io.FileInputStream')) {
        text = text.replace(
            'import java.util.Properties',
            'import java.io.FileInputStream\nimport java.util.Properties',
        );
    }
    const signingBlock = `    // anhe-android-signing
    signingConfigs {
        create("release") {
            val keystorePropertiesFile = rootProject.file("keystore.properties")
            val keystoreProperties = Properties()
            if (keystorePropertiesFile.exists()) {
                keystoreProperties.load(FileInputStream(keystorePropertiesFile))
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["password"] as String
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["password"] as String
            }
        }
    }
`;
    if (!/signingConfigs\s*\{/.test(text)) {
        text = text.replace(/^ {4}buildTypes \{/m, `${signingBlock}    buildTypes {`);
    }
    if (!/getByName\("release"\)[\s\S]*?signingConfig/.test(text)) {
        text = text.replace(
            /^ {8}getByName\("release"\) \{/m,
            `        getByName("release") {
            val releaseSigning = signingConfigs.findByName("release")
            if (releaseSigning?.storeFile != null) {
                signingConfig = releaseSigning
            }`,
        );
    }
    fs.writeFileSync(appGradlePath, text, 'utf8');
    console.log('[prepare-android-ci] patched app/build.gradle.kts for release signing');
}

function findBuildToolsDir() {
    const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
    if (!sdk) return null;
    const btDir = path.join(sdk, 'build-tools');
    if (!fs.existsSync(btDir)) return null;
    const versions = fs.readdirSync(btDir).sort().reverse();
    return versions.length > 0 ? path.join(btDir, versions[0]) : null;
}

function collectFilesRecursive(dir) {
    if (!fs.existsSync(dir)) return [];
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) results.push(...collectFilesRecursive(full));
        else if (entry.name.endsWith('.apk')) results.push(full);
    }
    return results;
}

function collectAndSignApk(version, outDir) {
    const apkRoot = path.join(appDir, 'build', 'outputs', 'apk');
    const apks = collectFilesRecursive(apkRoot);
    if (apks.length === 0) {
        throw new Error(`No APK files found under ${apkRoot}`);
    }

    const signed = apks.filter((p) => !p.endsWith('-unsigned.apk'));
    let targetApk = signed[0];

    if (!targetApk) {
        const unsigned = apks[0];
        const bt = findBuildToolsDir();
        if (!bt) {
            throw new Error('Only unsigned APK found and Android build-tools directory is missing');
        }
        const info = ensureKeystore();
        const zipalign = path.join(bt, process.platform === 'win32' ? 'zipalign.exe' : 'zipalign');
        const apksigner = path.join(
            bt,
            process.platform === 'win32' ? 'apksigner.bat' : 'apksigner',
        );
        const aligned = unsigned.replace(/-unsigned\.apk$/, '-aligned.apk');
        const finalSigned = unsigned.replace(/-unsigned\.apk$/, '.apk');

        execFileSync(zipalign, ['-p', '-f', '4', unsigned, aligned], { stdio: 'inherit' });
        execFileSync(
            apksigner,
            [
                'sign',
                '--ks',
                info.keystore,
                '--ks-key-alias',
                info.alias,
                '--ks-pass',
                `pass:${info.password}`,
                '--key-pass',
                `pass:${info.password}`,
                '--v1-signing-enabled',
                'true',
                '--v2-signing-enabled',
                'true',
                '--v3-signing-enabled',
                'true',
                '--out',
                finalSigned,
                aligned,
            ],
            { stdio: 'inherit' },
        );
        targetApk = finalSigned;
    }

    const bt = findBuildToolsDir();
    if (bt) {
        const apksigner = path.join(
            bt,
            process.platform === 'win32' ? 'apksigner.bat' : 'apksigner',
        );
        if (fs.existsSync(apksigner)) {
            execFileSync(apksigner, ['verify', '--verbose', targetApk], { stdio: 'inherit' });
        }
    }

    const resolvedOut = path.resolve(root, outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    const fileName = version ? `FreeMusicOnline_${version}.apk` : path.basename(targetApk);
    const dest = path.join(resolvedOut, fileName);
    fs.copyFileSync(targetApk, dest);
    console.log(`[prepare-android-ci] collected signed APK -> ${dest}`);
}

const args = parseArgs(process.argv.slice(2));
if (args.prepare) {
    applyGradleMirrors();
    syncAndroidIcons();
    patchNetworkSecurityConfig();
    const info = ensureKeystore();
    writeKeystoreProperties(info);
    patchAppGradle();
}
if (args.collect) {
    collectAndSignApk(args.version, args.outDir);
}
