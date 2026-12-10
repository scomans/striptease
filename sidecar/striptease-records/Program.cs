// striptease-records: reads plugins with Mutagen and reports field-level differences of
// records. Talks JSON lines over stdin/stdout (protocol 1, see
// crates/actions/striptease-tools/src/sidecar.rs):
//
//   → {"id":1,"method":"diffRecord","params":{...}}
//   ← {"id":1,"result":{...}}   or   {"id":1,"error":"message"}
//
// Methods:
//   hello                                   → {protocol, mutagen}
//   diffRecord  {release, dataFolder, plugins:[{name,path}], formKey, recordType}
//               → {formKey, recordType, editorId, plugins:[names], fields:[{path, values:{plugin: text|null}}]}
//   diffPlugins {release, dataFolder, plugins:[{name,path}, {name,path}], limit}
//               → {shared, differing, identical, records:[{formKey, recordType, editorId, fields:[paths]}]}
//
// Plugins are opened as binary overlays (lazy, nothing copied) and kept open between calls
// (keyed by path and modification time), so repeated questions about the same load order
// cost only the record lookups. `recordType` (the signature, e.g. WEAP) lets Mutagen index
// only that record type: under a second for Skyrim.esm instead of about five.
//
// Localized plugins: Mutagen finds the game's BSA list through the game INI, which it
// cannot locate under Proton. The helper therefore extracts the strings files of the BSAs
// in `dataFolder` and the plugin's folder (plus loose Strings/) into a cache folder in the
// temp directory and hands that to Mutagen.
using System.Collections;
using System.Globalization;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

using Mutagen.Bethesda;
using Mutagen.Bethesda.Archives;
using Mutagen.Bethesda.Plugins;
using Mutagen.Bethesda.Plugins.Records;
using Mutagen.Bethesda.Skyrim;
using Mutagen.Bethesda.Strings;
using Noggog;

namespace Striptease.Records;

public static class Program
{
    const int Protocol = 1;

    public static int Main()
    {
        var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        // Anything a library prints must not end up in the protocol stream.
        Console.SetOut(TextWriter.Null);
        using var stdin = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        var cache = new ModCache();
        string? line;
        while ((line = stdin.ReadLine()) != null)
        {
            if (line.Length == 0) continue;
            JsonNode? id = null;
            JsonObject reply;
            try
            {
                var req = JsonNode.Parse(line)!.AsObject();
                id = req["id"]?.DeepClone();
                var method = req["method"]?.GetValue<string>() ?? "";
                var p = req["params"] as JsonObject ?? new JsonObject();
                JsonNode result = method switch
                {
                    "hello" => new JsonObject
                    {
                        ["protocol"] = Protocol,
                        ["mutagen"] = typeof(SkyrimMod).Assembly.GetName().Version?.ToString() ?? "?",
                    },
                    "diffRecord" => Diff.Record(cache, p),
                    "diffPlugins" => Diff.Plugins(cache, p),
                    _ => throw new ArgumentException($"unknown method '{method}'"),
                };
                reply = new JsonObject { ["id"] = id, ["result"] = result };
            }
            catch (Exception e)
            {
                reply = new JsonObject { ["id"] = id?.DeepClone(), ["error"] = e.Message };
            }
            stdout.WriteLine(reply.ToJsonString());
        }
        return 0;
    }
}

/// Open plugins, by path; reopened when the file changed.
sealed class ModCache
{
    sealed class Entry
    {
        public required ISkyrimModDisposableGetter Mod;
        public required DateTime Modified;
        public Dictionary<FormKey, IMajorRecordGetter>? Records;
        public Mutagen.Bethesda.Plugins.Cache.ILinkCache? Cache;
    }

    readonly Dictionary<string, Entry> open = new(StringComparer.OrdinalIgnoreCase);

    Entry Get(string path, SkyrimRelease release, string? dataFolder)
    {
        var modified = File.GetLastWriteTimeUtc(path);
        if (open.TryGetValue(path, out var e) && e.Modified == modified) return e;
        e?.Mod.Dispose();
        // Localized plugins: strings from the game's and the plugin's own folder (see
        // StringsFolders), since Mutagen cannot find the game's INI under Proton.
        var sources = new List<string>();
        if (!string.IsNullOrEmpty(dataFolder)) sources.Add(dataFolder);
        var own = Path.GetDirectoryName(Path.GetFullPath(path));
        if (own != null && !sources.Any(x => Path.GetFullPath(x).TrimEnd('/', '\\').Equals(own, StringComparison.OrdinalIgnoreCase))) sources.Add(own);
        var strings = StringsFolders.For(release, sources);
        if (strings != null) StringsFolders.MatchCase(strings, Path.GetFileNameWithoutExtension(path));
        var builder = SkyrimMod.Create(release).FromPath(path);
        // The strings come from our folder; pointing Mutagen's BSA search there too (it holds
        // no archives) keeps it from reading the folder tables of every texture/voice BSA.
        var mod = strings == null ? builder.Construct() : builder.WithStringsFolder(strings).WithBsaFolder(strings).Construct();
        e = new Entry { Mod = mod, Modified = modified };
        open[path] = e;
        // Keep the number of open files bounded.
        if (open.Count > 256)
        {
            foreach (var k in open.Keys.Where(k => k != path).Take(64).ToList())
            {
                open[k].Mod.Dispose();
                open.Remove(k);
            }
        }
        return e;
    }

    /// One record. With its signature (`WEAP`) the link cache indexes only that record type;
    /// without it the whole plugin is indexed once (seconds for Skyrim.esm).
    public IMajorRecordGetter? Find(string path, SkyrimRelease release, string? dataFolder, FormKey key, string? signature)
    {
        var e = Get(path, release, dataFolder);
        if (e.Records != null) return e.Records.GetValueOrDefault(key);
        var getter = signature == null ? null : RecordTypes.Getter(signature);
        if (getter == null) return Records(path, release, dataFolder).GetValueOrDefault(key);
        e.Cache ??= e.Mod.ToImmutableLinkCache();
        return RecordTypes.Resolve(e.Cache, getter, key);
    }

    public Dictionary<FormKey, IMajorRecordGetter> Records(string path, SkyrimRelease release, string? dataFolder)
    {
        var e = Get(path, release, dataFolder);
        if (e.Records == null)
        {
            var d = new Dictionary<FormKey, IMajorRecordGetter>();
            foreach (var r in e.Mod.EnumerateMajorRecords()) d[r.FormKey] = r;
            e.Records = d;
        }
        return e.Records;
    }
}

/// A folder with the `.strings`/`.dlstrings`/`.ilstrings` files of the given folders: from
/// their BSAs first, then loose `Strings/` files (loose files win, like in the game).
/// Built once per set of folders and reused while the sources are unchanged.
static class StringsFolders
{
    static readonly Dictionary<string, string?> Built = new(StringComparer.OrdinalIgnoreCase);

    static bool IsStrings(string name)
    {
        var l = name.ToLowerInvariant();
        return l.EndsWith(".strings") || l.EndsWith(".dlstrings") || l.EndsWith(".ilstrings");
    }

    /// BSAs store names in lower case, but Mutagen only accepts `<Plugin>_<Language>.STRINGS`
    /// with the plugin's spelling (e.g. `Update_English.DLSTRINGS`): rename the plugin's files
    /// to that. Renamed, not linked: two spellings of the same file make Mutagen skip both.
    public static void MatchCase(string dir, string stem)
    {
        var prefix = stem + "_";
        foreach (var f in Directory.EnumerateFiles(dir))
        {
            var name = Path.GetFileName(f);
            if (!name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
            var dot = name.LastIndexOf('.');
            if (dot <= prefix.Length) continue;
            var lang = name[prefix.Length..dot];
            var want = prefix + char.ToUpperInvariant(lang[0]) + lang[1..].ToLowerInvariant() + name[dot..].ToUpperInvariant();
            if (name == want) continue;
            // Through a temporary name: on Windows the two names are the same file.
            var tmp = f + ".rename";
            File.Move(f, tmp, true);
            File.Move(tmp, Path.Combine(dir, want), true);
        }
    }

    public static string? For(SkyrimRelease release, List<string> sources)
    {
        var existing = sources.Where(Directory.Exists).ToList();
        if (existing.Count == 0) return null;
        // Fingerprint: folders plus size and time of every BSA and loose strings file.
        var sb = new StringBuilder();
        var inputs = new List<(string Dir, List<string> Bsas, List<string> Loose)>();
        foreach (var dir in existing)
        {
            var bsas = Directory.EnumerateFiles(dir, "*.bsa").Order(StringComparer.OrdinalIgnoreCase).ToList();
            var looseDir = Directory.EnumerateDirectories(dir).FirstOrDefault(d => Path.GetFileName(d).Equals("strings", StringComparison.OrdinalIgnoreCase));
            var loose = looseDir == null ? new List<string>() : Directory.EnumerateFiles(looseDir).Where(f => IsStrings(f)).ToList();
            inputs.Add((dir, bsas, loose));
            sb.Append(dir).Append('|');
            foreach (var f in bsas.Concat(loose))
            {
                var i = new FileInfo(f);
                sb.Append(f).Append(':').Append(i.Length).Append(':').Append(i.LastWriteTimeUtc.Ticks).Append('|');
            }
        }
        var key = sb.ToString();
        if (Built.TryGetValue(key, out var cached)) return cached;
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(key)))[..16];
        var target = Path.Combine(Path.GetTempPath(), "striptease-records", "strings-" + hash);
        if (!Directory.Exists(target))
        {
            var tmp = target + ".tmp-" + Environment.ProcessId;
            if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
            Directory.CreateDirectory(tmp);
            var count = 0;
            foreach (var (_, bsas, loose) in inputs)
            {
                foreach (var bsa in bsas)
                {
                    try
                    {
                        var reader = Archive.CreateReader(release.ToGameRelease(), bsa);
                        foreach (var f in reader.Files)
                        {
                            var rel = f.Path.Replace('\\', '/');
                            if (!rel.StartsWith("strings/", StringComparison.OrdinalIgnoreCase) || !IsStrings(rel)) continue;
                            File.WriteAllBytes(Path.Combine(tmp, Path.GetFileName(rel)), f.GetBytes());
                            count++;
                        }
                    }
                    catch (Exception)
                    {
                        // An unreadable archive: its strings stay unresolved.
                    }
                }
                foreach (var f in loose)
                {
                    File.Copy(f, Path.Combine(tmp, Path.GetFileName(f)), true);
                    count++;
                }
            }
            if (count == 0)
            {
                Directory.Delete(tmp, true);
                Built[key] = null;
                return null;
            }
            try
            {
                Directory.Move(tmp, target);
            }
            catch (IOException)
            {
                // Another helper built it at the same time.
                Directory.Delete(tmp, true);
            }
        }
        Built[key] = target;
        return target;
    }
}

/// Record signature → Mutagen getter interface, from the generated `*_Registration` classes.
static class RecordTypes
{
    static Dictionary<string, Type>? map;
    static readonly Dictionary<Type, MethodInfo> resolvers = new();

    public static Type? Getter(string signature)
    {
        map ??= Build();
        return map.GetValueOrDefault(signature);
    }

    static Dictionary<string, Type> Build()
    {
        var bySig = new Dictionary<string, List<Type>>();
        foreach (var t in typeof(SkyrimMod).Assembly.GetTypes())
        {
            if (!t.Name.EndsWith("_Registration", StringComparison.Ordinal)) continue;
            var sig = t.GetField("TriggeringRecordType", BindingFlags.Public | BindingFlags.Static)?.GetValue(null)?.ToString();
            var getter = t.GetField("GetterType", BindingFlags.Public | BindingFlags.Static)?.GetValue(null) as Type;
            if (sig == null || sig.Length != 4 || getter == null || !typeof(IMajorRecordGetter).IsAssignableFrom(getter)) continue;
            if (!bySig.TryGetValue(sig, out var l)) bySig[sig] = l = new List<Type>();
            l.Add(getter);
        }
        var d = new Dictionary<string, Type>();
        foreach (var (sig, types) in bySig)
        {
            // Several classes per signature (GMST: float, int, string, …): their common base.
            var common = types.FirstOrDefault(c => types.All(o => c.IsAssignableFrom(o)));
            if (common != null) d[sig] = common;
        }
        return d;
    }

    public static IMajorRecordGetter? Resolve(Mutagen.Bethesda.Plugins.Cache.ILinkCache cache, Type getter, FormKey key)
    {
        if (!resolvers.TryGetValue(getter, out var m))
        {
            var generic = typeof(Mutagen.Bethesda.Plugins.Cache.ILinkCache).GetMethods()
                .First(x => x.Name == "TryResolve" && x.IsGenericMethodDefinition && x.GetGenericArguments().Length == 1
                    && x.GetParameters() is var ps && ps.Length == 3 && ps[0].ParameterType == typeof(FormKey));
            m = generic.MakeGenericMethod(getter);
            resolvers[getter] = m;
        }
        var args = new object?[] { key, null, Mutagen.Bethesda.Plugins.Cache.ResolveTarget.Winner };
        return (bool)m.Invoke(cache, args)! ? args[1] as IMajorRecordGetter : null;
    }
}

static class Diff
{
    public static SkyrimRelease Release(JsonObject p) =>
        (p["release"]?.GetValue<string>() ?? "SkyrimSE") switch
        {
            "SkyrimVR" => SkyrimRelease.SkyrimVR,
            "SkyrimLE" => SkyrimRelease.SkyrimLE,
            _ => SkyrimRelease.SkyrimSE,
        };

    static string? DataFolder(JsonObject p) => p["dataFolder"]?.GetValue<string>();

    static List<(string Name, string Path)> PluginList(JsonObject p) =>
        (p["plugins"] as JsonArray ?? throw new ArgumentException("plugins missing"))
            .Select(n => (n!["name"]!.GetValue<string>(), n["path"]!.GetValue<string>()))
            .ToList();

    static string TypeName(IMajorRecordGetter r)
    {
        var n = r.GetType().Name;
        return n.EndsWith("BinaryOverlay", StringComparison.Ordinal) ? n[..^"BinaryOverlay".Length] : n;
    }

    public static JsonNode Record(ModCache cache, JsonObject p)
    {
        var release = Release(p);
        var text = p["formKey"]?.GetValue<string>() ?? throw new ArgumentException("formKey missing");
        if (!FormKey.TryFactory(text, out var key)) throw new ArgumentException($"'{text}' is not a FormKey");
        var present = new List<(string Name, Dictionary<string, string> Fields)>();
        IMajorRecordGetter? any = null;
        foreach (var (name, path) in PluginList(p))
        {
            var rec = cache.Find(path, release, DataFolder(p), key, p["recordType"]?.GetValue<string>());
            if (rec == null) continue;
            any ??= rec;
            present.Add((name, Flatten.Record(rec)));
        }
        var fields = new JsonArray();
        foreach (var path in present.SelectMany(x => x.Fields.Keys).Distinct().Order(StringComparer.Ordinal))
        {
            var values = present.Select(x => x.Fields.GetValueOrDefault(path)).ToList();
            if (values.Distinct().Count() <= 1) continue;
            var obj = new JsonObject();
            foreach (var (x, v) in present.Zip(values)) obj[x.Name] = v;
            fields.Add(new JsonObject { ["path"] = path, ["values"] = obj });
        }
        return new JsonObject
        {
            ["formKey"] = key.ToString(),
            ["recordType"] = any == null ? null : TypeName(any),
            ["editorId"] = any?.EditorID,
            ["plugins"] = new JsonArray(present.Select(x => (JsonNode)x.Name).ToArray()),
            ["fields"] = fields,
        };
    }

    public static JsonNode Plugins(ModCache cache, JsonObject p)
    {
        var release = Release(p);
        var list = PluginList(p);
        if (list.Count != 2) throw new ArgumentException("diffPlugins needs exactly two plugins");
        var limit = p["limit"]?.GetValue<int>() ?? 100;
        var a = cache.Records(list[0].Path, release, DataFolder(p));
        var b = cache.Records(list[1].Path, release, DataFolder(p));
        int shared = 0, differing = 0;
        var records = new JsonArray();
        foreach (var (key, ra) in a)
        {
            if (!b.TryGetValue(key, out var rb)) continue;
            shared++;
            var fa = Flatten.Record(ra);
            var fb = Flatten.Record(rb);
            var paths = fa.Keys.Union(fb.Keys)
                .Where(k => fa.GetValueOrDefault(k) != fb.GetValueOrDefault(k))
                .Order(StringComparer.Ordinal)
                .ToList();
            if (paths.Count == 0) continue;
            differing++;
            if (records.Count < limit)
                records.Add(new JsonObject
                {
                    ["formKey"] = key.ToString(),
                    ["recordType"] = TypeName(ra),
                    ["editorId"] = ra.EditorID ?? rb.EditorID,
                    ["fields"] = new JsonArray(paths.Select(x => (JsonNode)x).ToArray()),
                });
        }
        return new JsonObject
        {
            ["shared"] = shared,
            ["differing"] = differing,
            ["identical"] = shared - differing,
            ["records"] = records,
        };
    }
}

/// Turns a record into `path → text` pairs by walking its public getter properties.
static class Flatten
{
    const int MaxDepth = 8;
    const int MaxItems = 1024;

    /// Bookkeeping that differs between files without changing the record's content.
    static readonly HashSet<string> Skip = new(StringComparer.Ordinal)
    {
        "FormKey", "FormVersion", "VersionControl", "Version2", "MajorRecordFlagsRaw",
        "IsCompressed", "IsDeleted", "Registration", "StaticRegistration", "IsDisabled",
        "Disabled", "IsPersistent", "FormKeyIgnoreMask",
    };

    static readonly Dictionary<Type, PropertyInfo[]> Props = new();

    public static Dictionary<string, string> Record(IMajorRecordGetter r)
    {
        var d = new Dictionary<string, string>(StringComparer.Ordinal);
        Walk(r, "", 0, d);
        return d;
    }

    static bool IsChildRecords(Type t)
    {
        if (typeof(IMajorRecordGetter).IsAssignableFrom(t)) return true;
        if (t == typeof(string) || !typeof(IEnumerable).IsAssignableFrom(t)) return false;
        var items = t.IsGenericType ? t.GetGenericArguments() : t.GetInterfaces().Where(i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(IEnumerable<>)).SelectMany(i => i.GetGenericArguments()).ToArray();
        return items.Any(a => typeof(IMajorRecordGetter).IsAssignableFrom(a));
    }

    static PropertyInfo[] PropsOf(Type t)
    {
        if (Props.TryGetValue(t, out var ps)) return ps;
        ps = t.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Where(p => p.GetIndexParameters().Length == 0 && !Skip.Contains(p.Name))
            .Where(p => !p.Name.EndsWith("DataTypeState", StringComparison.Ordinal) && !p.Name.StartsWith("Versioning", StringComparison.Ordinal))
            // Padding and unused bytes (xEdit hides them as well).
            .Where(p => !p.Name.StartsWith("Unused", StringComparison.Ordinal))
            // Group bookkeeping and precomputed data the game rebuilds (like the noisy
            // subrecords on the Rust side).
            .Where(p => !p.Name.EndsWith("Timestamp", StringComparison.Ordinal) && !p.Name.EndsWith("UnknownGroupData", StringComparison.Ordinal) && p.Name != "MaxHeightData")
            // Child records (a cell's references, landscape and navmeshes, a topic's
            // responses, a worldspace's cells) are records of their own.
            .Where(p => !IsChildRecords(p.PropertyType) && p.Name != "SubCells" && p.Name != "TopCell")
            .OrderBy(p => p.Name, StringComparer.Ordinal)
            .ToArray();
        Props[t] = ps;
        return ps;
    }

    static void Walk(object? v, string path, int depth, Dictionary<string, string> d)
    {
        if (d.Count >= MaxItems) return;
        switch (v)
        {
            case null:
                return;
            case string s:
                d[path] = s;
                return;
            case IFormLinkGetter link:
                d[path] = link.IsNull ? "null" : link.FormKey.ToString();
                return;
            case FormKey fk:
                d[path] = fk.ToString();
                return;
            case ITranslatedStringGetter ts:
                d[path] = ts.String ?? "<string not found>";
                return;
            case ReadOnlyMemorySlice<byte> bytes:
                d[path] = Convert.ToHexString(bytes.Span.Length > 64 ? bytes.Span[..64] : bytes.Span) + (bytes.Span.Length > 64 ? $"…({bytes.Span.Length} bytes)" : "");
                return;
            case Enum e:
                d[path] = e.ToString();
                return;
            case IFormattable f when v.GetType().IsPrimitive || v is decimal:
                d[path] = f.ToString(null, CultureInfo.InvariantCulture);
                return;
            case bool b:
                d[path] = b ? "true" : "false";
                return;
        }
        var t = v.GetType();
        if (depth >= MaxDepth)
        {
            d[path] = Convert.ToString(v, CultureInfo.InvariantCulture) ?? "";
            return;
        }
        // Value types like P3Float or Color: their properties, or their text.
        if (t.IsValueType && !t.IsGenericType)
        {
            var text = v is IFormattable fv ? fv.ToString(null, CultureInfo.InvariantCulture) : v.ToString();
            d[path] = text ?? "";
            return;
        }
        if (v is IEnumerable list)
        {
            var i = 0;
            foreach (var item in list)
            {
                Walk(item, $"{path}[{i}]", depth + 1, d);
                if (++i >= MaxItems) break;
            }
            return;
        }
        foreach (var p in PropsOf(t))
        {
            object? x;
            try
            {
                x = p.GetValue(v);
            }
            catch (TargetInvocationException)
            {
                // Overlay getters throw for malformed data; skip the field.
                continue;
            }
            Walk(x, path.Length == 0 ? p.Name : $"{path}.{p.Name}", depth + 1, d);
        }
    }
}
