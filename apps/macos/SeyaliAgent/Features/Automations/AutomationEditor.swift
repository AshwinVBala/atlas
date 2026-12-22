import SwiftUI
import SeyaliCore

/// Creates a cloud Automation: name, instructions, model and a once, daily or weekly schedule in a time zone.
struct AutomationEditor: View {
    enum Kind: String, CaseIterable, Identifiable {
        case once = "Once"
        case daily = "Daily"
        case weekly = "Weekly"
        var id: String { rawValue }
    }

    let options: [ModelOption]
    let cloudAvailable: Bool
    let create: (NewCloudAutomation) async -> Bool

    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var instructions = ""
    @State private var kind: Kind = .daily
    @State private var time = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date()) ?? Date()
    @State private var date = Date().addingTimeInterval(3600)
    @State private var days: Set<Int> = [1, 2, 3, 4, 5]
    @State private var timeZone = TimeZone.current.identifier
    @State private var modelID: String?
    @State private var saving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Form {
                TextField("Name", text: $name)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Instructions")
                    TextEditor(text: $instructions)
                        .font(.body)
                        .frame(minHeight: 120)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.secondary.opacity(0.3)))
                }
                Picker("Model", selection: $modelID) {
                    ForEach(options) { option in
                        Text(option.isDefault ? "\(option.name) (default)" : option.name).tag(Optional(option.id))
                    }
                }
                Picker("Repeat", selection: $kind) {
                    ForEach(Kind.allCases) { kind in Text(kind.rawValue).tag(kind) }
                }
                .pickerStyle(.segmented)
                switch kind {
                case .once:
                    DatePicker("Run at", selection: $date, in: Date()..., displayedComponents: [.date, .hourAndMinute])
                case .daily:
                    DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
                case .weekly:
                    DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
                    HStack(spacing: 6) {
                        Text("Days")
                        ForEach(0..<7, id: \.self) { day in
                            Toggle(Calendar.current.veryShortWeekdaySymbols[day], isOn: Binding(
                                get: { days.contains(day) },
                                set: { on in if on { days.insert(day) } else { days.remove(day) } }
                            ))
                            .toggleStyle(.button)
                        }
                    }
                }
                Picker("Time zone", selection: $timeZone) {
                    ForEach(TimeZone.knownTimeZoneIdentifiers, id: \.self) { identifier in
                        Text(identifier).tag(identifier)
                    }
                }
                LabeledContent("Runs in") {
                    Text("Your organization's cloud. It cannot answer approval questions, so anything your rules mark for approval is refused there.")
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .formStyle(.grouped)

            if !cloudAvailable {
                Label("Cloud Automations are not available right now: the console's cloud worker has not checked in.", systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.orange)
                    .padding(.horizontal, 20)
            }
            if let problem = draft?.problems.first, !name.isEmpty || !instructions.isEmpty {
                Text(problem).foregroundStyle(.secondary).padding(.horizontal, 20)
            }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(saving ? "Creating…" : "Create") {
                    guard let draft = draft else { return }
                    saving = true
                    Task {
                        let created = await create(draft)
                        saving = false
                        if created { dismiss() }
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(saving || draft == nil || !(draft?.problems.isEmpty ?? false))
            }
            .padding(20)
        }
        .frame(width: 560, height: 640)
        .onAppear {
            modelID = modelID ?? (options.first(where: { $0.isDefault }) ?? options.first)?.id
        }
    }

    private var draft: NewCloudAutomation? {
        guard let option = options.first(where: { $0.id == modelID }) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone.current
        let clock = calendar.dateComponents([.hour, .minute], from: time)
        let hour = clock.hour ?? 9
        let minute = clock.minute ?? 0
        let schedule: AutomationSchedule
        switch kind {
        case .once:
            schedule = .once(timezone: timeZone, at: Int64(date.timeIntervalSince1970 * 1000))
        case .daily:
            schedule = .daily(timezone: timeZone, hour: hour, minute: minute)
        case .weekly:
            schedule = .weekly(timezone: timeZone, daysOfWeek: days.sorted(), hour: hour, minute: minute)
        }
        return NewCloudAutomation(name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                                  instructions: instructions.trimmingCharacters(in: .whitespacesAndNewlines),
                                  schedule: schedule, model: option.automationRef)
    }
}
