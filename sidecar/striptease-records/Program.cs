// striptease-records: reads plugins with Mutagen and reports field-level differences of
// records. Talks JSON lines over stdin/stdout (protocol 1, see
// crates/striptease-tools/src/sidecar.rs):
//
//   → {"id":1,"method":"diffRecord","params":{...}}
//   ← {"id":1,"result":{...}}   or   {"id":1,"error":"message"}
//
// Methods:
//   hello                                   → {protocol, mutagen}
//   diffRecord  {release, plugins:[{name,path}], formKey}
//               → {formKey, recordType, editorId, plugins:[names], fields:[{path, values:{plugin: text|null}}]}
//   diffPlugins {release, plugins:[{name,path}, {name,path}], limit}
//               → {shared, differing, identical, records:[{formKey, recordType, editorId, fields:[paths]}]}
//
// Plugins are opened as binary overlays (lazy, nothing copied) and kept open between calls
// (keyed by path and modification time), so repeated questions about the same load order
// cost only the record lookups.
using System.Collections;
using System.Globalization;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

using Mutagen.Bethesda;
using Mutagen.Bethesda.Plugins;
using Mutagen.Bethesda.Plugins.Records;
using Mutagen.Bethesda.Skyrim;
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
    }

    readonly Dictionary<string, Entry> open = new(StringComparer.OrdinalIgnoreCase);

    Entry Get(string path, SkyrimRelease release)
    {
        var modified = File.GetLastWriteTimeUtc(path);
        if (open.TryGetValue(path, out var e) && e.Modified == modified) return e;
        e?.Mod.Dispose();
        var mod = SkyrimMod.CreateFromBinaryOverlay(path, release);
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

    public Dictionary<FormKey, IMajorRecordGetter> Records(string path, SkyrimRelease release)
    {
        var e = Get(path, release);
        if (e.Records == null)
        {
            var d = new Dictionary<FormKey, IMajorRecordGetter>();
            foreach (var r in e.Mod.EnumerateMajorRecords()) d[r.FormKey] = r;
            e.Records = d;
        }
        return e.Records;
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
            if (!cache.Records(path, release).TryGetValue(key, out var rec)) continue;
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
        var a = cache.Records(list[0].Path, release);
        var b = cache.Records(list[1].Path, release);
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

    static PropertyInfo[] PropsOf(Type t)
    {
        if (Props.TryGetValue(t, out var ps)) return ps;
        ps = t.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Where(p => p.GetIndexParameters().Length == 0 && !Skip.Contains(p.Name))
            .Where(p => !p.Name.EndsWith("DataTypeState", StringComparison.Ordinal) && !p.Name.StartsWith("Versioning", StringComparison.Ordinal))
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
                d[path] = ts.String ?? "";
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
