import {
  type CommitmentReport,
  type CommitmentReportPerson,
  formatCommitmentMonth,
  formatDueDate,
} from '@/lib/performance/five-percent-commitments';
import PDFDocument from 'pdfkit';

const MARGIN = 48;
const PAGE_WIDTH = 595.28;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const FOOTER_TEXT = 'Control Hub | Confidential';
const FOOTER_SPACE = 20;
const STATUS_COLUMN_WIDTH = 86;

const COLORS = {
  ink: '#193154',
  text: '#334155',
  muted: '#6B7C93',
  divider: '#E7EDF5',
  panel: '#F5F8FC',
  done: '#047857',
  open: '#B45309',
  overdue: '#BE123C',
} as const;

function describeStatus(commitment: CommitmentReportPerson['commitments'][number]): {
  text: string;
  color: string;
} {
  switch (commitment.status) {
    case 'done':
      return { text: `DONE ${formatManilaDate(commitment.completedAt ?? '')}`, color: COLORS.done };
    case 'done_late':
      return {
        text: `LATE ${formatManilaDate(commitment.completedAt ?? '')}`,
        color: COLORS.done,
      };
    case 'not_done':
      return { text: 'NOT DONE', color: COLORS.muted };
    case 'overdue':
      return { text: 'OVERDUE', color: COLORS.overdue };
    default:
      return { text: 'OPEN', color: COLORS.open };
  }
}

function percent(done: number, total: number): string {
  return total === 0 ? '0%' : `${Math.round((done / total) * 100)}%`;
}

function formatManilaDate(value: string, withYear = false): string {
  return new Date(value).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
    timeZone: 'Asia/Manila',
  });
}

function ensureSpace(doc: PDFKit.PDFDocument, neededHeight: number): void {
  if (doc.y + neededHeight > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
  }
}

function sectionHeading(doc: PDFKit.PDFDocument, title: string): void {
  ensureSpace(doc, 60);
  doc.font('Helvetica-Bold').fontSize(12).fillColor(COLORS.ink).text(title, MARGIN, doc.y, {
    width: CONTENT_WIDTH,
  });
  const lineY = doc.y + 4;
  doc
    .moveTo(MARGIN, lineY)
    .lineTo(MARGIN + CONTENT_WIDTH, lineY)
    .lineWidth(1)
    .strokeColor(COLORS.divider)
    .stroke();
  doc.y = lineY + 10;
}

function drawStats(doc: PDFKit.PDFDocument, report: CommitmentReport): void {
  const stats = [
    {
      label: 'Submitted',
      value: `${report.submittedCount} / ${report.expectedCount}`,
      hint: 'reflections',
    },
    {
      label: 'Commitments done',
      value: `${report.commitmentsDone} / ${report.commitmentsTotal}`,
      hint: percent(report.commitmentsDone, report.commitmentsTotal),
    },
    { label: 'Overdue', value: String(report.overdueCount), hint: 'no reason yet' },
    { label: 'Not done', value: String(report.notDoneCount), hint: 'reason given' },
  ];
  const gap = 8;
  const boxWidth = (CONTENT_WIDTH - gap * (stats.length - 1)) / stats.length;
  const boxHeight = 58;
  const top = doc.y;

  stats.forEach((stat, index) => {
    const x = MARGIN + index * (boxWidth + gap);
    doc.roundedRect(x, top, boxWidth, boxHeight, 6).fillColor(COLORS.panel).fill();
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor(COLORS.muted)
      .text(stat.label.toUpperCase(), x + 10, top + 10, { width: boxWidth - 20, lineBreak: false });
    doc
      .font('Helvetica-Bold')
      .fontSize(16)
      .fillColor(COLORS.ink)
      .text(stat.value, x + 10, top + 24, { width: boxWidth - 20, lineBreak: false });
    if (stat.hint) {
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(COLORS.muted)
        .text(stat.hint, x + 10, top + 44, { width: boxWidth - 20, lineBreak: false });
    }
  });

  doc.y = top + boxHeight + 18;
}

function drawDepartments(doc: PDFKit.PDFDocument, report: CommitmentReport): void {
  if (report.departments.length === 0) return;

  sectionHeading(doc, 'By department');
  const columns = [
    { label: 'Department', width: CONTENT_WIDTH - 210, align: 'left' as const },
    { label: 'People', width: 60, align: 'right' as const },
    { label: 'Done', width: 80, align: 'right' as const },
    { label: 'Rate', width: 70, align: 'right' as const },
  ];

  const drawRow = (cells: Array<string>, bold: boolean) => {
    ensureSpace(doc, 18);
    const y = doc.y;
    let x = MARGIN;
    columns.forEach((column, index) => {
      doc
        .font(bold ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(9)
        .fillColor(bold ? COLORS.muted : COLORS.text)
        .text(cells[index] ?? '', x, y, {
          width: column.width,
          align: column.align,
          lineBreak: false,
        });
      x += column.width;
    });
    doc.y = y + 16;
  };

  drawRow(
    columns.map((column) => column.label),
    true
  );
  for (const department of report.departments) {
    drawRow(
      [
        department.name,
        String(department.people),
        `${department.done} / ${department.total}`,
        percent(department.done, department.total),
      ],
      false
    );
  }
  doc.moveDown(1);
}

function drawPeople(doc: PDFKit.PDFDocument, report: CommitmentReport): void {
  sectionHeading(doc, 'Commitments by person');

  if (report.people.length === 0) {
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor(COLORS.muted)
      .text('No 5% reflections were submitted for this month.', MARGIN, doc.y, {
        width: CONTENT_WIDTH,
      });
    doc.moveDown(1);
    return;
  }

  const textX = MARGIN + STATUS_COLUMN_WIDTH;
  const textWidth = CONTENT_WIDTH - STATUS_COLUMN_WIDTH;

  for (const person of report.people) {
    ensureSpace(doc, 90);
    const headerY = doc.y;
    doc
      .font('Helvetica-Bold')
      .fontSize(10.5)
      .fillColor(COLORS.ink)
      .text(person.name, MARGIN, headerY, { width: CONTENT_WIDTH - 90, lineBreak: false });
    doc
      .font('Helvetica-Bold')
      .fontSize(9)
      .fillColor(person.done === person.total ? COLORS.done : COLORS.muted)
      .text(`${person.done} / ${person.total} done`, MARGIN + CONTENT_WIDTH - 90, headerY + 1, {
        width: 90,
        align: 'right',
        lineBreak: false,
      });
    doc
      .font('Helvetica')
      .fontSize(8.5)
      .fillColor(COLORS.muted)
      .text(person.department, MARGIN, headerY + 14, { width: CONTENT_WIDTH, lineBreak: false });
    doc.y = headerY + 30;

    for (const commitment of person.commitments) {
      const body = `${commitment.label}: ${commitment.action.trim() || '-'}`;
      doc.font('Helvetica').fontSize(9.5);
      const bodyHeight = doc.heightOfString(body, { width: textWidth });
      ensureSpace(doc, Math.min(bodyHeight, 120) + 8);
      const rowY = doc.y;

      const statusLabel = describeStatus(commitment);
      doc
        .font('Helvetica-Bold')
        .fontSize(8)
        .fillColor(statusLabel.color)
        .text(statusLabel.text, MARGIN, rowY + 1, {
          width: STATUS_COLUMN_WIDTH - 8,
          lineBreak: false,
        });
      doc
        .font('Helvetica')
        .fontSize(9.5)
        .fillColor(COLORS.text)
        .text(body, textX, rowY, { width: textWidth });
      doc.y = Math.max(doc.y, rowY + 12) + 5;
    }

    const dividerY = doc.y + 3;
    doc
      .moveTo(MARGIN, dividerY)
      .lineTo(MARGIN + CONTENT_WIDTH, dividerY)
      .lineWidth(0.5)
      .strokeColor(COLORS.divider)
      .stroke();
    doc.y = dividerY + 10;
  }
}

function drawPending(doc: PDFKit.PDFDocument, report: CommitmentReport): void {
  if (report.pending.length === 0) return;

  doc.moveDown(0.5);
  sectionHeading(doc, `No reflection submitted yet (${report.pending.length})`);
  for (const person of report.pending) {
    ensureSpace(doc, 16);
    const y = doc.y;
    doc
      .font('Helvetica')
      .fontSize(9.5)
      .fillColor(COLORS.text)
      .text(person.name, MARGIN, y, { width: CONTENT_WIDTH / 2, lineBreak: false });
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor(COLORS.muted)
      .text(person.department, MARGIN + CONTENT_WIDTH / 2, y, {
        width: CONTENT_WIDTH / 2,
        lineBreak: false,
      });
    doc.y = y + 15;
  }
}

export function getCommitmentReportFileName(monthKey: string): string {
  return `5-percent-commitments-${monthKey}.pdf`;
}

export async function renderCommitmentReportPdf(
  report: CommitmentReport,
  generatedAt: Date = new Date()
): Promise<Buffer> {
  const monthLabel = formatCommitmentMonth(report.monthKey);
  const title = `5% Reflection Commitments - ${monthLabel}`;

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: MARGIN + FOOTER_SPACE },
      bufferPages: true,
      info: { Title: title, Author: 'Control Hub' },
    });

    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('error', (error) => reject(error));
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    doc.font('Helvetica-Bold').fontSize(18).fillColor(COLORS.ink).text(title);
    doc.moveDown(0.3);
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor(COLORS.muted)
      .text(
        `Progress on the Work, Family, and Personal commitments set in the ${monthLabel} 5% Reflection, due ${formatDueDate(report.dueDate)}. Reasons for unfinished commitments are kept in Control Hub. Generated ${formatManilaDate(generatedAt.toISOString(), true)}.`,
        { width: CONTENT_WIDTH }
      );
    doc.moveDown(1);

    drawStats(doc, report);
    drawDepartments(doc, report);
    drawPeople(doc, report);
    drawPending(doc, report);

    const pages = doc.bufferedPageRange();
    for (let pageIndex = pages.start; pageIndex < pages.start + pages.count; pageIndex += 1) {
      doc.switchToPage(pageIndex);
      // Drop the bottom margin so writing in the footer band doesn't auto-add a page.
      doc.page.margins.bottom = 0;
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor('#94A3B8')
        .text(
          `${FOOTER_TEXT} | Page ${pageIndex + 1} of ${pages.count}`,
          MARGIN,
          doc.page.height - MARGIN,
          {
            width: CONTENT_WIDTH,
            align: 'center',
            lineBreak: false,
          }
        );
    }

    doc.end();
  });
}
