package com.superproductivity.superproductivity.widget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class WidgetConfigAndFilterTest {

    @Test
    fun clampOpacity_staysWithin20To100() {
        assertEquals(20, WidgetConfig.clampOpacity(0))
        assertEquals(20, WidgetConfig.clampOpacity(15))
        assertEquals(65, WidgetConfig.clampOpacity(65))
        assertEquals(100, WidgetConfig.clampOpacity(150))
    }

    @Test
    fun filterAndSort_hidesDoneWhenEnabled() {
        val tasks = listOf(
            WidgetTask("1", "Open", isDone = false, projectColor = null),
            WidgetTask("2", "Done", isDone = true, projectColor = null),
        )
        val result = WidgetData.filterAndSort(tasks, hideDone = true, sortOrder = WidgetSortOrder.DEFAULT)
        assertEquals(listOf("1"), result.map { it.id })
    }

    @Test
    fun filterAndSort_sortsByPriorityDescending() {
        val tasks = listOf(
            WidgetTask("low", "Low", isDone = false, projectColor = null, priority = 1),
            WidgetTask("high", "High", isDone = false, projectColor = null, priority = 3),
            WidgetTask("med", "Medium", isDone = false, projectColor = null, priority = 2),
        )
        val result = WidgetData.filterAndSort(tasks, hideDone = false, sortOrder = WidgetSortOrder.PRIORITY)
        assertEquals(listOf("high", "med", "low"), result.map { it.id })
    }

    @Test
    fun filterAndSort_sortsOverdueAndDueDatesFirst() {
        val tasks = listOf(
            WidgetTask("none", "No due", isDone = false, projectColor = null),
            WidgetTask("later", "Later", isDone = false, projectColor = null, dueDay = "2026-12-30"),
            WidgetTask("overdue", "Late", isDone = false, projectColor = null, dueDay = "2026-12-01", isOverdue = true),
        )
        val result = WidgetData.filterAndSort(tasks, hideDone = false, sortOrder = WidgetSortOrder.DUE)
        assertEquals(listOf("overdue", "later", "none"), result.map { it.id })
    }

    @Test
    fun parseForConfig_readsLegacyV1SnapshotSafely() {
        val legacyJson = """
            {
              "v": 1,
              "dayStr": "2026-12-27",
              "validUntil": 9999999999999,
              "tasks": [{"id": "t1", "title": "Legacy task", "isDone": false}]
            }
        """.trimIndent()
        val tasks = WidgetData.parseForConfig(legacyJson, emptyMap(), WidgetConfig(sourceType = WidgetSourceType.TODAY))
        assertEquals(1, tasks.size)
        assertEquals("Legacy task", tasks[0].title)
        assertNull(tasks[0].priority)
    }

    @Test
    fun formatDueBadge_formatsOverdueTodayAndDate() {
        assertEquals(
            "Overdue · 12-01",
            WidgetData.formatDueBadge(
                WidgetTask("1", "A", false, null, dueDay = "2026-12-01", isOverdue = true),
                todayStr = "2026-12-27",
            ),
        )
        assertEquals(
            "Today",
            WidgetData.formatDueBadge(
                WidgetTask("2", "B", false, null, dueDay = "2026-12-27"),
                todayStr = "2026-12-27",
            ),
        )
        assertNull(
            WidgetData.formatDueBadge(
                WidgetTask("3", "Done", true, null, dueDay = "2026-12-01", isOverdue = true),
                todayStr = "2026-12-27",
            ),
        )
    }

    @Test
    fun alphaForOpacity_mapsPercentToByteRange() {
        assertEquals(51, WidgetConfig.alphaForOpacity(20))
        assertEquals(255, WidgetConfig.alphaForOpacity(100))
        assertEquals(255, WidgetConfig.alphaForOpacity(140))
    }
}
