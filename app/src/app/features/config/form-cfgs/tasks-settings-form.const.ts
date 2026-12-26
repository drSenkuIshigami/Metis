import { ConfigFormSection, TasksConfig } from '../global-config.model';
import { T } from '../../../t.const';

export const TASKS_SETTINGS_FORM_CFG: ConfigFormSection<TasksConfig> = {
  title: T.GCF.TASKS.TITLE,
  key: 'tasks',
  items: [
    {
      key: 'isConfirmBeforeDelete',
      type: 'checkbox',
      templateOptions: {
        label: T.GCF.TASKS.IS_CONFIRM_BEFORE_DELETE,
      },
    },
    {
      key: 'isAutoAddWorkedOnToToday',
      type: 'checkbox',
      templateOptions: {
        label: T.GCF.TASKS.IS_AUTO_ADD_WORKED_ON_TO_TODAY,
      },
    },
    {
      key: 'isAutoMarkParentAsDone',
      type: 'checkbox',
      templateOptions: {
        label: T.GCF.TASKS.IS_AUTO_MARK_PARENT_AS_DONE,
      },
    },
    {
      key: 'isTrayShowCurrent',
      type: 'checkbox',
      templateOptions: {
        label: T.GCF.TASKS.IS_TRAY_SHOW_CURRENT,
      },
    },
    {
      key: 'isMarkdownFormattingInNotesEnabled',
      type: 'checkbox',
      templateOptions: {
        label: T.GCF.TASKS.IS_MARKDOWN_FORMATTING_IN_NOTES_ENABLED,
      },
    },
    {
      key: 'defaultProjectId',
      type: 'project-select',
      templateOptions: {
        label: T.GCF.TASKS.DEFAULT_PROJECT,
        // "None" is meaningless here: an unset default still routes new tasks to
        // the Inbox, so the option only confused users (#7891). Inbox is itself a
        // selectable project, so hiding "None" leaves no functionality behind.
        hideNoneOption: true,
      },
    },
    {
      key: 'priorityIconPreset',
      // Shows each preset's icons next to its name; see main.ts for registration.
      type: 'priority-icon-preset-select',
      defaultValue: 'chevrons',
      templateOptions: {
        label: T.GCF.TASKS.PRIORITY_ICON_PRESET,
      },
    },
    {
      key: 'isKeepAddTaskBarOptions',
      type: 'checkbox',
      templateOptions: {
        label:
          'Keep selected task options (tags, priority, dates, estimate, repeat) while adding multiple tasks',
      },
    },
    {
      key: 'defaultTaskPriority',
      type: 'select',
      templateOptions: {
        label: 'Default priority for new tasks',
        options: [
          { label: 'None', value: null },
          { label: 'Low', value: 1 },
          { label: 'Medium', value: 2 },
          { label: 'High', value: 3 },
        ],
      },
    },
    {
      key: 'defaultTaskDue',
      type: 'select',
      templateOptions: {
        label: 'Default planned date for new tasks',
        options: [
          { label: 'None', value: 'none' },
          { label: 'Today', value: 'today' },
          { label: 'Tomorrow', value: 'tomorrow' },
        ],
      },
    },
    {
      key: 'defaultTaskEstimateMs',
      type: 'select',
      templateOptions: {
        label: 'Default time estimate for new tasks',
        options: [
          { label: 'None', value: null },
          { label: '15m', value: 15 * 60 * 1000 },
          { label: '30m', value: 30 * 60 * 1000 },
          { label: '1h', value: 60 * 60 * 1000 },
          { label: '2h', value: 2 * 60 * 60 * 1000 },
        ],
      },
    },
    {
      key: 'defaultTaskTagTitles',
      type: 'input',
      templateOptions: {
        label: 'Default tags for new tasks (comma-separated names)',
      },
    },
    {
      key: 'notesTemplate',
      type: 'textarea',
      templateOptions: {
        rows: 5,
        label: T.GCF.TASKS.NOTES_TEMPLATE,
      },
    },
  ],
};
