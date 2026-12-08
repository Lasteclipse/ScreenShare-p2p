// appaudio: captura o som de UM programa (e dos processos filhos dele) no Windows 10 2004+.
// Uso: appaudio <hwnd>   (a janela escolhida; achamos o programa dono dela)
// Saída: áudio PCM 16 bits, 48 kHz, estéreo, intercalado, no stdout.
// Na stderr: "READY <pid>" quando começa, ou "ERROR <motivo>". Termina quando o stdin fecha (o app saiu).
using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;
using NAudio.Wave;

static class Program
{
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    static int Main(string[] args)
    {
        if (args.Length < 1 || !long.TryParse(args[0], out var hwnd))
            return Fail("uso: appaudio <hwnd>");
        GetWindowThreadProcessId(new IntPtr(hwnd), out var pid);
        if (pid == 0) return Fail("janela não encontrada");

        AudioClient client;
        try
        {
            client = AudioClient.ActivateProcessLoopbackAsync(pid, ProcessLoopbackMode.IncludeTargetProcessTree).GetAwaiter().GetResult();
        }
        catch (Exception e)
        {
            return Fail("captura por programa indisponível: " + e.Message);
        }

        var format = new WaveFormat(48000, 16, 2);
        var ready = new AutoResetEvent(false);
        try
        {
            client.Initialize(AudioClientShareMode.Shared,
                AudioClientStreamFlags.Loopback | AudioClientStreamFlags.EventCallback | AudioClientStreamFlags.AutoConvertPcm,
                200_000 /* 20 ms em unidades de 100 ns */, 0, format, Guid.Empty);
            client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
        }
        catch (Exception e)
        {
            return Fail("não deu para iniciar a captura: " + e.Message);
        }

        var capture = client.AudioCaptureClient;
        var stdout = Console.OpenStandardOutput();
        var running = true;
        // O app fechou o stdin (ou morreu): para
        new Thread(() =>
        {
            try { Console.OpenStandardInput().CopyTo(Stream.Null); } catch { }
            running = false;
            ready.Set();
        }) { IsBackground = true }.Start();

        client.Start();
        Console.Error.WriteLine($"READY {pid}");
        Console.Error.Flush();

        var buf = new byte[48000 * 4]; // 1 s de folga
        try
        {
            while (running)
            {
                ready.WaitOne(200);
                int packet;
                while (running && (packet = capture.GetNextPacketSize()) > 0)
                {
                    var data = capture.GetBuffer(out var frames, out var flags);
                    var bytes = frames * format.BlockAlign;
                    if (bytes > buf.Length) buf = new byte[bytes];
                    if ((flags & AudioClientBufferFlags.Silent) != 0) Array.Clear(buf, 0, bytes);
                    else Marshal.Copy(data, buf, 0, bytes);
                    capture.ReleaseBuffer(frames);
                    stdout.Write(buf, 0, bytes);
                }
                stdout.Flush();
            }
        }
        catch (IOException)
        {
            // o app parou de ler: fim normal
        }
        finally
        {
            try { client.Stop(); } catch { }
            client.Dispose();
        }
        return 0;
    }

    static int Fail(string msg)
    {
        Console.Error.WriteLine("ERROR " + msg);
        return 1;
    }
}
