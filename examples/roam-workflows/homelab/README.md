# Coordinate a homelab inspection

An operator inspects a server before another person schedules maintenance. These nets model both steps.
They do not contact a server or change a calendar.

1. Open two sessions in the same Pi Coding project. Keep both open.
2. In the inspection session, define and start [the check](check.pnet). Note the run ID in Petrus.
3. In the maintenance session, define [the workflow](workflow.pnet). Include [the inspection module](inspection.pnet)
   and [the window module](window.pnet) under their file names. Supply [the scenario](scenario.pnet) as the
   `scenario` field and [the play](maintenance.play) in `plays`. Start the workflow.
4. In the maintenance pane, expand **Project runs**. Enter a public label and select the inspection session.
   To let the operator report the check, select **Allow one source arrival**. Enter the inspection run ID
   and `inspection.report`. Select **Share run**.
5. In the inspection pane, select that run. Open **Project runs** and inspect the shared run.
   Check the owner and run ID. Select **Send inspection.report** when the inspection is complete.

The report is a person's action. The broker checks that the source run exists, not that the inspection passed.
The report adds one token to the fused place `inspection.checked`. The route `window.record` consumes that token.
A second report from the same run to the same transition repeats the receipt, not the arrival.

A project editor with Send in both sessions can share a run. A reader needs Read in both sessions.
To send an arrival, the operator also needs Send in both sessions and permission to report on the project item.
Without an explicit arrival, the reference is read-only. An unavailable answer does not confirm whether a report arrived.
Reopen the owner session, inspect the run and retry the same report if necessary.

To check the scenario without Pi, run `pnpm net-play examples/roam-workflows/homelab/maintenance.play` from the repository root.
