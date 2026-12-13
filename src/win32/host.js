/**
 * The service host of Windows, as C# source.
 *
 * A Windows service is a program that answers the service control manager; an arbitrary
 * command does not, and `sc start` fails with error 1053. So each service runs this host, which
 * is compiled when the service is registered, by the C# compiler of the .NET Framework that
 * Windows 10, 11 and Server carry (csc.exe). No program is downloaded: what runs is this source.
 *
 * The host reads service.json beside it and runs the program by it. The host puts itself in a
 * job that ends everything in it when the host ends, so nothing it starts outlives it, even when
 * it is killed. Each run of the program gets a job of its own, ended on stop and before a
 * restart, so a program and what it started end together. Its stdout and stderr go to the log
 * files, and it is started again by the restart policy:
 *   always      again whenever it ends, after 2 s
 *   on-failure  again when it ends with an exit code other than 0; the service stops when it
 *               exits 0
 *   never       the service stops when the program ends, with the program's exit code (which
 *               the service manager reports, and the node reads as failed)
 *
 * queries: how does @fnet/service run a program as a Windows service · error 1053 · why is a
 * service host compiled
 */

export const HOST_VERSION = 2;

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
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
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

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    string program, arguments, workingDirectory, restart, stdoutPath, stderrPath, hostLog;
    Dictionary<string, object> environment;
    // The host's own job: nothing it starts outlives it, even when the host is killed.
    static IntPtr hostJob = IntPtr.Zero;
    // The job of the program being run: stopping or restarting ends it and what it started.
    IntPtr childJob = IntPtr.Zero;
    Process child;
    bool stopping;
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

    static IntPtr KillOnCloseJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        var info = new ExtendedLimit();
        info.Basic.LimitFlags = KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(ExtendedLimit)))) { CloseHandle(job); return IntPtr.Zero; }
        return job;
    }

    protected override void OnStart(string[] args)
    {
        if (hostJob == IntPtr.Zero) Log("could not put the host in a job (error " + Marshal.GetLastWin32Error() + "): a program it starts may outlive it");
        Launch();
    }

    void EndChildJob()
    {
        if (childJob == IntPtr.Zero) return;
        TerminateJobObject(childJob, 0);
        CloseHandle(childJob);
        childJob = IntPtr.Zero;
    }

    void Launch()
    {
        lock (gate)
        {
            if (stopping) return;
            EndChildJob();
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
            childJob = KillOnCloseJob();
            if (childJob == IntPtr.Zero || !AssignProcessToJobObject(childJob, child.Handle))
                Log("could not put pid " + child.Id + " in a job (error " + Marshal.GetLastWin32Error() + "): stopping ends the program, and what it started ends with the host");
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
        lock (gate) { if (stopping) return; }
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
        Process running;
        lock (gate)
        {
            stopping = true;
            running = child;
            EndChildJob();
        }
        try { if (running != null && !running.HasExited) { running.Kill(); running.WaitForExit(10000); } } catch { }
        Log("stopped");
    }

    protected override void OnShutdown() { OnStop(); }

    public static void Main(string[] args)
    {
        hostJob = KillOnCloseJob();
        if (hostJob != IntPtr.Zero && !AssignProcessToJobObject(hostJob, Process.GetCurrentProcess().Handle)) { CloseHandle(hostJob); hostJob = IntPtr.Zero; }
        string configPath = args.Length > 0 ? args[0] : Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "service.json");
        ServiceBase.Run(new FnetServiceHost(configPath));
    }
}
`;
