using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.AccessControl;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

// One relay-owned child, private stdin/stdout only. No listeners, shell commands or path-based child I/O.
internal static class WindowsSecureFiles {
    const int MaxText = 256 * 1024, MaxPatchText = 8 * 1024 * 1024, MaxLine = 2 * 1024 * 1024;
    const uint ReadControl = 0x20000, WriteDac = 0x40000;
    const uint DirectoryAccess = 0x100081, FileReadAccess = 0x100081, TempAccess = 0x110183;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MaxLine, RecursionLimit = 16 };
    static readonly List<SafeFileHandle> Roots = new List<SafeFileHandle>();
    static string RootPath;
    static FileInfo RootInfo;
    static SafeFileHandle Root { get { return Roots[Roots.Count - 1]; } }

    [StructLayout(LayoutKind.Sequential)] struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes { public int Length; public IntPtr RootDirectory, ObjectName; public uint Attributes; public IntPtr SecurityDescriptor, SecurityQualityOfService; }
    [StructLayout(LayoutKind.Sequential)] struct IoStatus { public IntPtr Status, Information; }
    [StructLayout(LayoutKind.Sequential)] struct FileInfo {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Access, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
        public long Size { get { return ((long)SizeHigh << 32) | SizeLow; } }
    }
    [StructLayout(LayoutKind.Sequential)] struct BasicInfo { public long Created, Access, Written, Changed; public uint Attributes; }
    sealed class ToolError : Exception {
        public readonly string Code; public readonly bool Unknown;
        public ToolError(string code, bool unknown = false) : base(code) { Code = code; Unknown = unknown; }
    }
    [DllImport("ntdll.dll")] static extern int NtCreateFile(out SafeFileHandle h, uint access, ref ObjectAttributes oa, out IoStatus io, IntPtr allocation, uint attributes, uint share, uint disposition, uint options, IntPtr ea, uint eaLength);
    [DllImport("ntdll.dll")] static extern int NtSetInformationFile(SafeFileHandle h, out IoStatus io, IntPtr info, uint length, int type);
    [DllImport("ntdll.dll")] static extern uint RtlNtStatusToDosError(int status);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(SafeFileHandle h, out FileInfo info);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int type, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int type, out BasicInfo info, uint length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll")] static extern uint GetFileType(SafeFileHandle h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool FlushFileBuffers(SafeFileHandle h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(SafeFileHandle h, int type, ref byte data, uint length);

    static ToolError WinError(uint error) {
        if (error == 267) return new ToolError("path_not_directory");
        if (error == 2 || error == 3) return new ToolError("path_not_found");
        if (error == 80 || error == 183) return new ToolError("file_already_exists");
        if (error == 5) return new ToolError("permission_denied");
        if (error == 32 || error == 33) return new ToolError("file_changed_before_write");
        if (error == 1920 || error == 1921 || error == 4390 || error == 4392 || error == 681) return new ToolError("symlink_or_invalid_path");
        return new ToolError("windows_file_operation_failed");
    }
    static void Check(bool ok) { if (!ok) throw WinError((uint)Marshal.GetLastWin32Error()); }
    static FileInfo Info(SafeFileHandle h) { FileInfo i; Check(GetFileInformationByHandle(h, out i)); return i; }
    static long ChangeTime(SafeFileHandle h) { BasicInfo i; Check(GetFileInformationByHandleEx(h, 0, out i, (uint)Marshal.SizeOf(typeof(BasicInfo)))); return i.Changed; }
    static string Final(SafeFileHandle h) {
        var text = new StringBuilder(32768); uint size = GetFinalPathNameByHandleW(h, text, (uint)text.Capacity, 0);
        if (size == 0 || size >= text.Capacity) throw new ToolError("workspace_escape");
        return text.ToString().TrimEnd('\\');
    }
    static bool Identity(FileInfo a, FileInfo b) { return a.Volume == b.Volume && a.IdHigh == b.IdHigh && a.IdLow == b.IdLow; }
    static bool TimeEqual(System.Runtime.InteropServices.ComTypes.FILETIME a, System.Runtime.InteropServices.ComTypes.FILETIME b) {
        return a.dwHighDateTime == b.dwHighDateTime && a.dwLowDateTime == b.dwLowDateTime;
    }
    static void Validate(SafeFileHandle h, bool directory) {
        var i = Info(h);
        if (GetFileType(h) != 1 || (i.Attributes & 0x400) != 0 || ((i.Attributes & 0x10) != 0) != directory)
            throw new ToolError("symlink_or_invalid_path");
        if (!directory && i.Links != 1) throw new ToolError("regular_single_link_file_required");
    }
    static void WithinRoot(SafeFileHandle h) {
        var p = Final(h);
        if (Info(h).Volume != RootInfo.Volume || !(p.Equals(RootPath, StringComparison.OrdinalIgnoreCase)
            || p.StartsWith(RootPath + "\\", StringComparison.OrdinalIgnoreCase))) throw new ToolError("workspace_escape");
    }
    static SafeFileHandle Relative(SafeFileHandle parent, string name, bool directory, bool create = false, uint extraAccess = 0, bool ensureDirectory = false) {
        IntPtr text = Marshal.StringToHGlobalUni(name), pointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
        try {
            var u = new UnicodeString { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)(name.Length * 2 + 2), Buffer = text };
            Marshal.StructureToPtr(u, pointer, false);
            var oa = new ObjectAttributes { Length = Marshal.SizeOf(typeof(ObjectAttributes)), RootDirectory = parent.DangerousGetHandle(), ObjectName = pointer, Attributes = 0x1000 };
            SafeFileHandle h; IoStatus io;
            // No FILE_SHARE_DELETE: ancestors cannot move. Directory WRITE sharing is required by NT rename.
            // Reparse changes on a pinned directory make relative opens fail, rather than follow its new target.
            int status = NtCreateFile(out h, (directory ? DirectoryAccess : create ? TempAccess : FileReadAccess) | extraAccess,
                ref oa, out io, IntPtr.Zero, 0, directory ? 3u : create ? 0u : 1u, ensureDirectory ? 3u : create ? 2u : 1u,
                0x200020u | (directory ? 1u : 0x40u), IntPtr.Zero, 0);
            if (status < 0) { if (h != null) h.Dispose(); throw WinError(RtlNtStatusToDosError(status)); }
            try { Validate(h, directory); return h; } catch { h.Dispose(); throw; }
        } finally { Marshal.FreeHGlobal(pointer); Marshal.FreeHGlobal(text); }
    }
    static string[] Parts(string input, bool list) {
        if (list && input == ".") return new string[0];
        if (String.IsNullOrEmpty(input) || input.Length > 1024 || Regex.IsMatch(input, @"%(2f|5c)", RegexOptions.IgnoreCase))
            throw new ToolError("relative_path_required");
        string[] parts = input.Split('/');
        if (parts.Length > 64) throw new ToolError("relative_path_required");
        foreach (string part in parts) if (part.Length == 0 || part.Length > 255 || part == "." || part == ".."
            || part.EndsWith(".") || part.EndsWith(" ") || Regex.IsMatch(part, "[\\\\<>:\"|?*\\x00-\\x1f]")
            || Regex.IsMatch(part, @"^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9¹²³])(\..*)?$", RegexOptions.IgnoreCase))
            throw new ToolError("relative_path_required");
        return parts;
    }
    static void Initialize(string root) {
        if (Roots.Count != 0 || root == null || !Regex.IsMatch(root, @"^[a-zA-Z]:[\\/]")) throw new ToolError("workspace_root_changed");
        string normalized = root.Replace('/', '\\').TrimEnd('\\');
        string[] parts = normalized.Length > 2 ? Parts(normalized.Substring(3).Replace('\\', '/'), true) : new string[0];
        if (normalized.Length == 2) parts = new string[0];
        var drive = CreateFileW("\\\\?\\" + normalized.Substring(0, 2) + "\\", DirectoryAccess, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        if (drive.IsInvalid) { drive.Dispose(); throw WinError((uint)Marshal.GetLastWin32Error()); }
        Roots.Add(drive); Validate(drive, true);
        foreach (var part in parts) Roots.Add(Relative(Root, part, true));
        RootPath = Final(Root); RootInfo = Info(Root);
        if (!RootPath.Equals("\\\\?\\" + normalized, StringComparison.OrdinalIgnoreCase)) throw new ToolError("workspace_root_changed");
    }
    sealed class Walk : IDisposable {
        readonly List<SafeFileHandle> handles = new List<SafeFileHandle>();
        public SafeFileHandle Parent;
        public Walk(string[] parts, bool list, bool createParents = false) {
            Parent = Root;
            try { for (int i = 0; i < parts.Length - (list ? 0 : 1); i++) {
                try { Parent = Relative(Parent, parts[i], true, ensureDirectory: createParents); }
                catch (ToolError error) {
                    if (i < parts.Length - 1 && error.Code == "path_not_found") throw new ToolError("parent_not_found");
                    throw;
                }
                handles.Add(Parent); WithinRoot(Parent);
            } } catch { Dispose(); throw; }
        }
        public void Dispose() { for (int i = handles.Count - 1; i >= 0; i--) handles[i].Dispose(); handles.Clear(); }
    }
    sealed class ReadResult { public byte[] Bytes; public string Text, Sha; public FileInfo Info; public FileSecurity Security; }
    static string Sha(byte[] bytes) { using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant(); }
    static ReadResult Read(SafeFileHandle h, int max = MaxText, bool readAccessRules = false) {
        Validate(h, false); WithinRoot(h); var before = Info(h); long changed = ChangeTime(h);
        if (before.Size > max) throw new ToolError("file_too_large");
        // The FileStream takes this handle, never a filename; duplicate ownership is avoided by the caller.
        using (var stream = new FileStream(h, FileAccess.Read, 4096, false)) {
            byte[] buffer = new byte[(int)before.Size + 1]; int size = 0, got;
            while (size < buffer.Length && (got = stream.Read(buffer, size, buffer.Length - size)) != 0) size += got;
            if (size > max) throw new ToolError("file_too_large");
            var after = Info(h);
            if (!Identity(before, after) || before.Size != after.Size || size != after.Size || !TimeEqual(before.Written, after.Written)
                || !TimeEqual(before.Created, after.Created) || changed != ChangeTime(h) || after.Links != 1) throw new ToolError("file_changed_during_read");
            byte[] bytes = new byte[size]; Buffer.BlockCopy(buffer, 0, bytes, 0, size); string text;
            try { text = Utf8.GetString(bytes); } catch (DecoderFallbackException) { throw new ToolError("utf8_text_only"); }
            if (text.IndexOf('\0') >= 0) throw new ToolError("utf8_text_only");
            return new ReadResult { Bytes = bytes, Text = text, Sha = Sha(bytes), Info = after, Security = readAccessRules ? stream.GetAccessControl() : null };
        }
    }
    static int Option(Dictionary<string, object> options, string key, int fallback) {
        object value;
        return options != null && options.TryGetValue(key, out value) ? Convert.ToInt32(value) : fallback;
    }
    static object Slice(string input, ReadResult read, Dictionary<string, object> options) {
        int first = Option(options, "start_line", 1), last = Option(options, "end_line", Int32.MaxValue);
        int max = Option(options, "max_bytes", MaxText);
        if (first < 1 || last < first) throw new ToolError("invalid_end_line");
        if (max < 1 || max > MaxText) throw new ToolError("invalid_max_bytes");
        byte[] bytes = read.Bytes;
        int total = 0, start = bytes.Length, end = bytes.Length;
        for (int i = 0; i < bytes.Length; ) {
            if (++total == first) start = i;
            int nl = Array.IndexOf(bytes, (byte)10, i);
            i = nl < 0 ? bytes.Length : nl + 1;
            if (total == last) end = i;
        }
        int size = Math.Max(0, end - start), count = Math.Min(size, max);
        while (count > 0 && count < size && (bytes[start + count] & 0xc0) == 0x80) count--;
        return new { path = input, text = Utf8.GetString(bytes, start, count), size = bytes.Length,
            sha256 = read.Sha, total_lines = total, truncated = size > max };
    }
    sealed class DirectoryEntry {
        public string name { get; set; }
        public string type { get; set; }
    }
    static object List(SafeFileHandle directory, string input, int limit, string cursor) {
        Validate(directory, true); WithinRoot(directory);
        var entries = new List<DirectoryEntry>(); bool more = false, restart = true;
        bool paged = cursor != null;
        Comparison<DirectoryEntry> byName = (a, b) => StringComparer.Ordinal.Compare(a.name, b.name);
        IntPtr buffer = Marshal.AllocHGlobal(65536);
        try { while (true) {
            if (!GetFileInformationByHandleEx(directory, restart ? 11 : 10, buffer, 65536)) {
                uint e = (uint)Marshal.GetLastWin32Error(); if (e == 18) break; throw WinError(e);
            }
            restart = false; int offset = 0;
            while (true) {
                int next = Marshal.ReadInt32(buffer, offset), length = Marshal.ReadInt32(buffer, offset + 60);
                uint attributes = (uint)Marshal.ReadInt32(buffer, offset + 56);
                string name = Marshal.PtrToStringUni(IntPtr.Add(buffer, offset + 104), length / 2);
                if (name != "." && name != ".." && (!paged || StringComparer.Ordinal.Compare(name, cursor) > 0)) {
                    if (!paged && entries.Count == limit) { more = true; break; }
                    entries.Add(new DirectoryEntry { name = name, type = (attributes & 0x400) != 0
                        ? "symlink-denied" : (attributes & 0x10) != 0 ? "directory" : "file" });
                    if (paged && entries.Count > 2 * (limit + 1)) {
                        entries.Sort(byName);
                        entries.RemoveRange(limit + 1, entries.Count - limit - 1);
                    }
                }
                if (next == 0) break; offset += next;
            }
            if (more) break;
        } } finally { Marshal.FreeHGlobal(buffer); }
        if (paged) {
            entries.Sort(byName);
            more = entries.Count > limit;
            if (more) {
                entries.RemoveRange(limit, entries.Count - limit);
                return new { path = input, entries = entries, truncated = true, next_cursor = entries[limit - 1].name };
            }
        }
        return new { path = input, entries = entries, truncated = more };
    }
    static void Rename(SafeFileHandle source, SafeFileHandle parent, string name, bool replace) {
        byte[] text = Encoding.Unicode.GetBytes(name); int offset = IntPtr.Size * 2, size = offset + 4 + text.Length + 2;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            for (int i = 0; i < size; i++) Marshal.WriteByte(buffer, i, 0);
            Marshal.WriteByte(buffer, 0, replace ? (byte)1 : (byte)0);
            Marshal.WriteIntPtr(buffer, IntPtr.Size, parent.DangerousGetHandle()); Marshal.WriteInt32(buffer, offset, text.Length);
            Marshal.Copy(text, 0, IntPtr.Add(buffer, offset + 4), text.Length); IoStatus io;
            int status = NtSetInformationFile(source, out io, buffer, (uint)size, 10);
            if (status < 0) throw WinError(RtlNtStatusToDosError(status));
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    static object Write(SafeFileHandle parent, string name, string input, string content, string expected, string oldText = null) {
        bool patching = oldText != null, creating = expected == null, published = false;
        int max = patching ? MaxPatchText : MaxText;
        ReadResult previous = null;
        if (!creating) {
            using (var h = Relative(parent, name, false, false, patching ? ReadControl : 0u)) previous = Read(h, max, patching);
            if (previous.Sha != expected) throw new ToolError("expected_sha256_mismatch");
        }
        if (patching) {
            int start = previous.Text.IndexOf(oldText, StringComparison.Ordinal);
            if (start < 0) throw new ToolError("patch_text_not_found");
            if (previous.Text.IndexOf(oldText, start + 1, StringComparison.Ordinal) >= 0) throw new ToolError("patch_text_ambiguous");
            content = previous.Text.Substring(0, start) + content + previous.Text.Substring(start + oldText.Length);
        }
        byte[] data;
        try { data = Utf8.GetBytes(content); } catch (EncoderFallbackException) { throw new ToolError("invalid_or_oversized_utf8"); }
        if (data.Length > max || content.IndexOf('\0') >= 0) throw new ToolError("invalid_or_oversized_utf8");
        // FileStream.SetAccessControl needs READ_CONTROL as well as WRITE_DAC on the temporary handle.
        using (var temp = Relative(parent, ".ra-mcp-" + Guid.NewGuid().ToString("N") + ".tmp", false, true, patching ? ReadControl | WriteDac : 0u)) {
            try {
                WithinRoot(temp);
                using (var stream = new FileStream(temp, FileAccess.ReadWrite, 4096, false)) {
                    try {
                        stream.Write(data, 0, data.Length); stream.Flush(true);
                        if (patching) {
                            var access = new FileSecurity();
                            access.SetSecurityDescriptorBinaryForm(previous.Security.GetSecurityDescriptorBinaryForm(), AccessControlSections.Access);
                            stream.SetAccessControl(access);
                        }
                        if (!creating) using (var h = Relative(parent, name, false, false, patching ? ReadControl : 0u)) {
                            var current = Read(h, max, patching);
                            if (current.Sha != expected || !Identity(current.Info, previous.Info)
                                || patching && current.Security.GetSecurityDescriptorSddlForm(AccessControlSections.Access) != previous.Security.GetSecurityDescriptorSddlForm(AccessControlSections.Access))
                                throw new ToolError("file_changed_before_write");
                        }
                        // As on POSIX, expected SHA + identity is a pre-publication check, not a kernel CAS.
                        // A racing leaf rename can only be replaced, never followed outside the parent handle.
                        Rename(temp, parent, name, !creating); published = true;
                        Check(FlushFileBuffers(temp)); Validate(temp, false); WithinRoot(temp);
                        return new { path = input, size = data.Length, sha256 = Sha(data) };
                    } finally {
                        if (!published) { byte deleting = 1; Check(SetFileInformationByHandle(temp, 4, ref deleting, 1)); }
                    }
                }
            } catch { if (published) throw new ToolError("write_outcome_unknown", true); throw; }
        }
    }
    static object Execute(Dictionary<string, object> command) {
        string action = (string)command["action"];
        if (action == "init") {
            Initialize((string)command["root"]);
            return new { root = RootPath, volume = RootInfo.Volume, file_id = RootInfo.IdHigh.ToString("x8") + RootInfo.IdLow.ToString("x8") };
        }
        if (Roots.Count == 0 || !Identity(Info(Root), RootInfo)) throw new ToolError("workspace_root_changed");
        object rawOptions;
        command.TryGetValue("options", out rawOptions);
        var options = rawOptions as Dictionary<string, object>;
        string input = (string)command["path"]; var parts = Parts(input, action == "list");
        using (var walk = new Walk(parts, action == "list", action == "create" && Option(options, "create_parents", 0) == 1)) {
            if (action == "list") {
                object cursor;
                string after = options != null && options.TryGetValue("cursor", out cursor) ? cursor as string : null;
                return List(walk.Parent, input, Math.Min(512, Math.Max(1, Option(options, "limit", 128))), after);
            }
            if (action == "read_range") using (var h = Relative(walk.Parent, parts[parts.Length - 1], false)) {
                return Slice(input, Read(h, 8 * 1024 * 1024), options);
            }
            if (action == "read_search") using (var h = Relative(walk.Parent, parts[parts.Length - 1], false)) {
                var r = Read(h, Math.Min(512 * 1024, Math.Max(1, Option(options, "max_bytes", MaxText))));
                return new { size = r.Bytes.Length, data = Convert.ToBase64String(r.Bytes) };
            }
            if (action == "read") using (var h = Relative(walk.Parent, parts[parts.Length - 1], false)) {
                var r = Read(h); return new { path = input, text = r.Text, size = r.Bytes.Length, sha256 = r.Sha };
            }
            if (action == "patch") return Write(walk.Parent, parts[parts.Length - 1], input,
                (string)command["content"], (string)command["expected"], (string)options["old_text"]);
            if (action == "create" || action == "save") return Write(walk.Parent, parts[parts.Length - 1], input,
                (string)command["content"], action == "create" ? null : (string)command["expected"]);
            throw new ToolError("windows_file_operation_failed");
        }
    }
    static string ReadLine() {
        var b = new StringBuilder(); int c;
        while ((c = Console.In.Read()) >= 0) { if (c == '\n') return b.ToString(); if (b.Length >= MaxLine) throw new ToolError("windows_file_protocol_error"); b.Append((char)c); }
        return b.Length == 0 ? null : b.ToString();
    }
    public static int Main() {
        Console.InputEncoding = new UTF8Encoding(false, true); Console.OutputEncoding = new UTF8Encoding(false);
        try { string line; while ((line = ReadLine()) != null) {
            object id = null; bool initializing = false;
            try {
                var command = Json.Deserialize<Dictionary<string, object>>(line); id = command["id"]; initializing = (string)command["action"] == "init";
                Console.WriteLine(Json.Serialize(new { id = id, result = Execute(command) }));
            } catch (ToolError e) { Console.WriteLine(Json.Serialize(new { id = id, error = e.Code, outcomeUnknown = e.Unknown })); if (initializing) return 1; }
            catch (Exception) { Console.WriteLine(Json.Serialize(new { id = id, error = "windows_file_operation_failed", outcomeUnknown = false })); if (initializing) return 1; }
        } return 0; } finally { for (int i = Roots.Count - 1; i >= 0; i--) Roots[i].Dispose(); }
    }
}
