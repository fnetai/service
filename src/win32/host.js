/**
 * The service host of Windows, as C# source.
 *
 * A Windows service is a program that answers the service control manager; an arbitrary
 * command does not, and `sc start` fails with error 1053. So each service runs this host, which
 * is compiled when the service is registered, by the C# compiler of the .NET Framework that
 * Windows 10, 11 and Server carry (csc.exe). No program is downloaded: what runs is this source.
 *
 * The host reads service.json beside it, starts the program in a job object (stopping the
 * service ends the program and everything it started), writes its stdout and stderr to the log
 * files, and starts it again by the restart policy:
 *   always      again whenever it ends, after 2 s
 *   on-failure  again when it ends with an exit code other than 0; the service stops when it
 *               exits 0
 *   never       the service stops when the program ends, with the program's exit code (which
 *               the service manager reports, and the node reads as failed)
 *
 * queries: how does @fnet/service run a program as a Windows service · error 1053 · why is a
 * service host compiled
 */

export const HOST_VERSION = 1;

export const HOST_SOURCE = String.raw`
// Written by @fnet/service (host version ${HOST_VERSION}). Compiled at register time.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public class FnetServiceHost : ServiceBase
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, uint length);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimit
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimit
    {
        public BasicLimit Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    const uint KILL_ON_JOB_CLOSE = 0x2000;

    string program, arguments, workingDirectory, restart, stdoutPath, stderrPath, hostLog;
    Dictionary<string, object> environment;
    IntPtr job;
    Process child;
    volatile bool stopping;
    readonly object gate = new object();

    public FnetServiceHost(string configPath)
    {
        var config = (Dictionary<string, object>)new JavaScriptSerializer().DeserializeObject(File.ReadAllText(configPath, Encoding.UTF8));
        ServiceName = (string)config["name"];
        program = (string)config["program"];
        arguments = (string)config["arguments"];
        workingDirectory = config.ContainsKey("workingDirectory") ? (string)config["workingDirectory"] : null;
        restart = (string)config["restart"];
        stdoutPath = (string)config["stdout"];
        stderrPath = (string)config["stderr"];
        hostLog = (string)config["hostLog"];
        environment = config.ContainsKey("environment") ? (Dictionary<string, object>)config["environment"] : new Dictionary<string, object>();
        CanStop = true;
        CanShutdown = true;
        AutoLog = false;
    }

    void Log(string line)
    {
        try { File.AppendAllText(hostLog, DateTime.UtcNow.ToString("o") + " " + line + Environment.NewLine, Encoding.UTF8); } catch { }
    }

    static void Append(string path, string line)
    {
        if (line == null) return;
        try
        {
            using (var stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
                writer.WriteLine(line);
        }
        catch { }
    }

    protected override void OnStart(string[] args)
    {
        job = CreateJobObject(IntPtr.Zero, null);
        var info = new ExtendedLimit();
        info.Basic.LimitFlags = KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(ExtendedLimit)));
        Launch();
    }

    void Launch()
    {
        lock (gate)
        {
            if (stopping) return;
            var info = new ProcessStartInfo(program, arguments);
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            if (!string.IsNullOrEmpty(workingDirectory)) info.WorkingDirectory = workingDirectory;
            foreach (var pair in environment) info.EnvironmentVariables[pair.Key] = Convert.ToString(pair.Value);
            child = new Process();
            child.StartInfo = info;
            child.EnableRaisingEvents = true;
            child.OutputDataReceived += (s, e) => Append(stdoutPath, e.Data);
            child.ErrorDataReceived += (s, e) => Append(stderrPath, e.Data);
            child.Exited += OnExited;
            child.Start();
            AssignProcessToJobObject(job, child.Handle);
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            Log("started " + program + " pid=" + child.Id);
        }
    }

    void OnExited(object sender, EventArgs e)
    {
        var process = (Process)sender;
        process.WaitForExit();
        int code = process.ExitCode;
        Log("exited code=" + code);
        if (stopping) return;
        bool again = restart == "always" || (restart == "on-failure" && code != 0);
        if (again)
        {
            Thread.Sleep(2000);
            try { Launch(); } catch (Exception error) { Log("could not start again: " + error.Message); ExitCode = 1; new Thread(Stop).Start(); }
            return;
        }
        ExitCode = code;
        new Thread(Stop).Start();
    }

    protected override void OnStop()
    {
        stopping = true;
        try { if (job != IntPtr.Zero) TerminateJobObject(job, 0); } catch { }
        try { if (child != null && !child.HasExited) child.WaitForExit(10000); } catch { }
        Log("stopped");
    }

    protected override void OnShutdown() { OnStop(); }

    public static void Main(string[] args)
    {
        string configPath = args.Length > 0 ? args[0] : Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "service.json");
        ServiceBase.Run(new FnetServiceHost(configPath));
    }
}
`;
