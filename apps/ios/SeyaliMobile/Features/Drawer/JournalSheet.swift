import SeyaliCore
import SwiftUI

/// The journal of the open session: the entries its agent wrote with the `journal` tool, by day, newest first, as far
/// back as the pages this iPhone has loaded. The full journal of a folder lives on the computer.
struct JournalSheet: View {
    let title: String
    let messages: [ControllerMessage]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let days = AgentJournalTimeline.days(AgentJournalCatchUp.entries(in: messages))
        NavigationStack {
            List {
                if days.isEmpty {
                    EmptyState(icon: "book", title: "No journal entries in this session yet")
                        .listRowBackground(Color.clear)
                }
                ForEach(days) { day in
                    Section {
                        ForEach(day.entries) { entry in
                            JournalEntryRow(entry: entry)
                        }
                    } header: {
                        Text(day.date.formatted(date: .abbreviated, time: .omitted))
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Journal")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}

struct JournalEntryRow: View {
    let entry: AgentJournalEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(entry.type.label)
                    .font(Typography.smallMedium)
                    .foregroundStyle(Theme.mutedForeground)
                if let proof = entry.proof {
                    Text(proof.passed ? "Passed" : "Failed")
                        .font(Typography.smallMedium)
                        .foregroundStyle(proof.passed ? Theme.successText : Theme.destructiveText)
                }
                Spacer(minLength: 0)
                if let date = entry.date {
                    Text(date.formatted(date: .omitted, time: .shortened))
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                }
            }
            Text(verbatim: entry.title)
                .font(Typography.bodySemibold)
                .foregroundStyle(Theme.foreground)
                .fixedSize(horizontal: false, vertical: true)
            if !entry.body.isEmpty {
                Text(MarkdownText.attributed(entry.body))
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .lineLimit(6)
            }
            if let command = entry.proof?.command {
                Text(verbatim: command)
                    .font(Typography.mono)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}
