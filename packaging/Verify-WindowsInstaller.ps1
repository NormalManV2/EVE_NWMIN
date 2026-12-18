param(
    [Parameter(Mandatory = $true)][string]$Msi,
    [Parameter(Mandatory = $true)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$msiPath = (Resolve-Path -LiteralPath $Msi).Path
$repository = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$output = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$installer = New-Object -ComObject WindowsInstaller.Installer
$database = $installer.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $installer, @($msiPath, 0))
function Read-ComProperty($Object, $Name, $Arguments) {
    $Object.GetType().InvokeMember($Name, 'GetProperty', $null, $Object, $Arguments)
}
function Read-MsiTable($Query, $Fields) {
    $view = $database.OpenView($Query)
    try {
        [void]$view.Execute()
        while ($row = $view.Fetch()) {
            $result = [ordered]@{}
            for ($index = 0; $index -lt $Fields.Count; $index++) {
                $result[$Fields[$index]] = Read-ComProperty $row StringData @($index + 1)
            }
            [pscustomobject]$result
        }
    } finally {
        [void]$view.Close()
    }
}

$properties = @{}
Read-MsiTable 'SELECT `Property`,`Value` FROM `Property`' @('name','value') | ForEach-Object {
    $properties[$_.name] = $_.value
}
$upgrade = '{71073092-30F9-433D-AC16-41E283F9CA19}'
$version = [regex]::Match((Get-Content -LiteralPath (Join-Path $repository 'build.gradle.kts') -Raw),
    '(?m)^version = "([^"]+)"').Groups[1].Value
$msiVersion = ($version -split '-', 2)[0]
$summary = Read-ComProperty $database SummaryInformation @(0)
$template = Read-ComProperty $summary Property @(7)
$packageCode = Read-ComProperty $summary Property @(9)
if ($version -eq '' -or $msiVersion -notmatch '^\d+\.\d+\.\d+$' -or
    $properties.ProductVersion -ne $msiVersion -or $properties.ProductName -ne 'WINTERCORE' -or
    $properties.Manufacturer -ne 'Nuclear Winter Mining INC' -or $properties.UpgradeCode -ne $upgrade -or
    $properties.ProductCode -notmatch '^\{[0-9a-f-]{36}\}$' -or $properties.ALLUSERS -or
    $template -notmatch '^x64;' -or $properties.JP_INSTALL_STARTMENU_SHORTCUT -ne '1') {
    throw 'Unexpected MSI identity, architecture, version, or installation scope.'
}
$upgradeRows = @(Read-MsiTable 'SELECT `UpgradeCode`,`VersionMin`,`VersionMax`,`Attributes`,`ActionProperty` FROM `Upgrade`' @('code','min','max','attributes','action'))
$upgradable = @($upgradeRows | Where-Object {
    $_.code -eq $upgrade -and $_.max -eq $msiVersion -and
    !$_.min -and (([int]$_.attributes -band 512) -eq 0) -and $_.action -eq 'JP_UPGRADABLE_FOUND'
})
if ($upgradable.Count -ne 1) { throw 'MSI does not declare a matching lower-version upgrade.' }
$directories = @{}
Read-MsiTable 'SELECT `Directory`,`Directory_Parent`,`DefaultDir` FROM `Directory`' @('id','parent','name') | ForEach-Object {
    $directories[$_.id] = $_
}
$shortcuts = @(Read-MsiTable 'SELECT `Directory_`,`Name`,`Target`,`WkDir` FROM `Shortcut`' @('folder','name','target','working'))
$files = @{}
Read-MsiTable 'SELECT `File`,`FileName` FROM `File`' @('id','name') | ForEach-Object { $files[$_.id] = $_.name }
if ($shortcuts.Count -ne 1 -or $directories[$shortcuts[0].folder].parent -ne 'ProgramMenuFolder' -or
    $shortcuts[0].working -ne 'INSTALLDIR' -or $directories.INSTALLDIR.parent -ne 'LocalAppDataFolder' -or
    ($files[($shortcuts[0].target -replace '^\[#|\]$', '')] -split '\|')[-1] -ne 'WINTERCORE.exe') {
    throw 'MSI shortcut target or per-user install location changed.'
}

$image = (New-Item -ItemType Directory -Path (Join-Path $output ('admin-' + [guid]::NewGuid()))).FullName
$log = Join-Path $image 'extract.log'
$process = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\msiexec.exe') -ArgumentList @(
    '/a', ('"{0}"' -f $msiPath), '/qn', ('TARGETDIR="{0}"' -f $image), '/l*v', ('"{0}"' -f $log)
) -PassThru -WindowStyle Hidden
if (!$process.WaitForExit(120000)) {
    $process.Kill()
    throw 'Administrative extraction timed out.'
}
if ($process.ExitCode -ne 0) { throw "Administrative extraction failed ($($process.ExitCode)). See $log." }
$app = Join-Path $image 'WINTERCORE'
$runtime = Join-Path $app 'runtime'
$cfg = Get-Content -LiteralPath (Join-Path $app 'app/WINTERCORE.cfg') -Raw
if (!(Test-Path -LiteralPath (Join-Path $app 'WINTERCORE.exe')) -or
    $cfg -notmatch '(?m)^app.mainclass=NormalManV2\.DesktopAudit\s*$') {
    throw 'Extracted desktop launcher is missing or points to the wrong main class.'
}
$mainJar = [regex]::Match($cfg, '(?m)^app.mainjar=\$APPDIR[\\/]([^\r\n]+)').Groups[1].Value
if (!$mainJar) {
    $mainJar = [regex]::Match($cfg, '(?m)^app.classpath=\$APPDIR[\\/]([^\r\n]+)').Groups[1].Value
}
if (!$mainJar) { throw 'Extracted launcher does not identify the main JAR.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead((Join-Path "$app/app" $mainJar))
try {
    $manifest = $archive.GetEntry('META-INF/MANIFEST.MF')
    $reader = New-Object IO.StreamReader($manifest.Open())
    try {
        if ($reader.ReadToEnd() -notmatch "(?m)^Implementation-Version: $([regex]::Escape($version))\s*$") {
            throw 'Extracted application version differs from the source version.'
        }
    } finally {
        $reader.Dispose()
    }
} finally {
    $archive.Dispose()
}

# jpackage strips java.exe. Use the matching JDK's diagnostic launcher in the
# extracted copy to exercise the bundled JVM, modules and JDBC native library.
$java = Join-Path $runtime 'bin/java.exe'
if (!(Test-Path -LiteralPath $java)) {
    Copy-Item -LiteralPath (Join-Path $env:JAVA_HOME 'bin/java.exe') -Destination $java
}
@'
import java.sql.DriverManager;

class InstallerProbe {
    public static void main(String[] args) throws Exception {
        if (!"21".equals(System.getProperty("java.specification.version"))
                || !"amd64".equals(System.getProperty("os.arch"))
                || !java.nio.file.Files.isSameFile(java.nio.file.Path.of(args[1]),
                        java.nio.file.Path.of(System.getProperty("java.home")))) {
            throw new IllegalStateException("Unexpected runtime");
        }
        try (var connection = DriverManager.getConnection("jdbc:sqlite:" + args[0]);
             var statement = connection.createStatement()) {
            statement.execute("CREATE TABLE smoke (value INTEGER NOT NULL)");
            statement.execute("INSERT INTO smoke VALUES (42)");
            try (var record = statement.executeQuery("SELECT value FROM smoke")) {
                if (!record.next() || record.getInt(1) != 42) throw new IllegalStateException("SQLite probe failed");
            }
        }
    }
}
'@ | Set-Content -LiteralPath (Join-Path $image 'InstallerProbe.java')
& (Join-Path $env:JAVA_HOME 'bin/javac.exe') --release 21 -d $image (Join-Path $image 'InstallerProbe.java')
if ($LASTEXITCODE) { throw 'Could not compile bundled-runtime probe.' }
& $java -cp "$image;$app/app/*" InstallerProbe (Join-Path $image 'smoke.sqlite') $runtime
if ($LASTEXITCODE) { throw 'Bundled Java/SQLite probe failed.' }

$tests = @{ tests = 0; failures = 0; errors = 0; skipped = 0 }
foreach ($result in Get-ChildItem -LiteralPath (Join-Path $repository 'build/test-results/test') -Filter 'TEST-*.xml') {
    [xml]$report = Get-Content -LiteralPath $result.FullName -Raw
    foreach ($key in @($tests.Keys)) { $tests[$key] += [int]$report.testsuite.GetAttribute($key) }
}
if (!$tests.tests -or $tests.failures -or $tests.errors -or $tests.skipped) {
    throw 'Complete Java test evidence with no skips, failures or errors is required.'
}
$gitArgs = @('-c', "safe.directory=$($repository.Replace('\','/'))", '-C', $repository)
$commit = & git @gitArgs rev-parse HEAD
if ($LASTEXITCODE) { throw 'Could not identify the Git commit.' }
$sourceFiles = & git @gitArgs -c core.quotepath=false ls-files --cached --others --exclude-standard -- src packaging gradle build.gradle.kts settings.gradle.kts gradlew.bat gradlew .github/workflows/windows-installer.yml
if ($LASTEXITCODE) { throw 'Could not enumerate the desktop source inputs.' }
$sourceHashes = foreach ($file in ($sourceFiles | Sort-Object -Unique)) {
    $path = Join-Path $repository $file
    if (Test-Path -LiteralPath $path -PathType Leaf) {
        [ordered]@{ path = $file; sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
    }
}
$checksum = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()
$name = Split-Path -Leaf $msiPath
$signature = (Get-AuthenticodeSignature -LiteralPath $msiPath).Status.ToString()
if ($signature -notin @('NotSigned', 'Valid')) { throw "Unexpected MSI signature state ($signature)." }
"$checksum  $name" | Set-Content -LiteralPath (Join-Path $output "$name.sha256") -Encoding ASCII
$wixVersion = (Get-Item (Get-Command light.exe).Source).VersionInfo.ProductVersion
$jdk = (Get-Content -LiteralPath (Join-Path $env:JAVA_HOME 'release') | Where-Object { $_ -match '^IMPLEMENTOR_VERSION=' }) -join ''
$gradleDistribution = (Get-Content -LiteralPath (Join-Path $repository 'gradle/wrapper/gradle-wrapper.properties') |
    Where-Object { $_ -match '^distributionUrl=' }) -join ''
[ordered]@{
    commit = $commit
    sourceFiles = @($sourceHashes)
    applicationVersion = $version
    msiVersion = $properties.ProductVersion
    productCode = $properties.ProductCode
    packageCode = $packageCode
    upgradeCode = $properties.UpgradeCode
    architecture = $template
    installer = $name
    sha256 = $checksum
    signature = $signature
    java = $jdk
    wix = $wixVersion
    gradle = $gradleDistribution
    workflow = @{ run = $env:GITHUB_RUN_ID; attempt = $env:GITHUB_RUN_ATTEMPT; ref = $env:GITHUB_REF }
    javaTests = $tests
    validation = @('MSI metadata', 'administrative extraction', 'bundled Java and synthetic SQLite probe')
} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $output 'installer-evidence.json') -Encoding UTF8
