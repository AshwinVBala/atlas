using System.Collections.Concurrent;

namespace SeyaliCore.Tests;

/// <summary>Runs async code on one thread with a synchronization context, the way WinUI's dispatcher runs view models.</summary>
public sealed class AsyncPump : SynchronizationContext
{
    private readonly BlockingCollection<(SendOrPostCallback Callback, object? State)> queue = [];

    public override void Post(SendOrPostCallback d, object? state)
    {
        try
        {
            queue.Add((d, state));
        }
        catch (InvalidOperationException)
        {
            ThreadPool.QueueUserWorkItem(_ => d(state));
        }
    }

    public override void Send(SendOrPostCallback d, object? state) => throw new NotSupportedException();

    public static void Run(Func<AsyncPump, Task> body)
    {
        var previous = Current;
        var pump = new AsyncPump();
        SetSynchronizationContext(pump);
        try
        {
            var task = body(pump);
            task.ContinueWith(_ => pump.queue.CompleteAdding(), TaskScheduler.Default);
            foreach (var (callback, state) in pump.queue.GetConsumingEnumerable()) callback(state);
            task.GetAwaiter().GetResult();
        }
        finally
        {
            SetSynchronizationContext(previous);
        }
    }

    public static async Task Until(string what, Func<bool> done, int seconds = 30, Func<string>? state = null)
    {
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        while (!done())
        {
            if (DateTime.UtcNow > deadline) Assert.Fail($"Timed out waiting for {what}. {state?.Invoke()}");
            await Task.Delay(50);
        }
    }
}
