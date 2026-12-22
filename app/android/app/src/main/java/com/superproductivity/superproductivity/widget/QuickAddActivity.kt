package com.superproductivity.superproductivity.widget

import android.os.Bundle
import android.content.Intent
import android.text.InputType
import android.util.Log
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.Toast
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.superproductivity.superproductivity.R
import com.superproductivity.superproductivity.CapacitorMainActivity

/**
 * The widget's "+": a small dialog over the home screen. The title goes to the
 * [CaptureInbox] like a share, so no WebView loads. The widget lists it at
 * once; the app adds it (short syntax applied) when it next opens: to the
 * widget's project when started from a project widget ([EXTRA_PROJECT_ID]),
 * otherwise to Today.
 */
class QuickAddActivity : AppCompatActivity() {
    private lateinit var input: EditText
    private val isNote: Boolean get() = intent.getBooleanExtra(EXTRA_NOTE, false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if ((intent.getStringExtra("METIS_PROFILE") ?: "Default") !=
            com.superproductivity.superproductivity.MetisProfileStorage.active) {
            openProtectedApp()
            return
        }
        val widgetId = intent.getIntExtra(EXTRA_WIDGET_ID, -1)
        if (widgetId >= 0 && !WidgetProfileSelection.matchesActive(this, widgetId)) {
            openProtectedApp()
            return
        }
        if (WidgetPrivacy.isHidden(this)) {
            openProtectedApp()
            return
        }
        setContentView(R.layout.activity_quick_add)
        input = findViewById(R.id.quick_add_input)
        if (isNote) {
            findViewById<TextView>(R.id.quick_add_title).setText(R.string.quick_capture_note_title)
            input.setHint(R.string.quick_capture_note_hint)
            input.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            input.imeOptions = EditorInfo.IME_ACTION_NONE
            input.minLines = 3
        }
        input.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) save()
            actionId == EditorInfo.IME_ACTION_DONE
        }
        findViewById<Button>(R.id.quick_add_save).setOnClickListener { save() }
        findViewById<Button>(R.id.quick_add_cancel).setOnClickListener { finish() }
    }

    private fun save() {
        // A double tap (button + IME action) must not save the title twice.
        if (isFinishing) return
        val widgetId = intent.getIntExtra(EXTRA_WIDGET_ID, -1)
        if (widgetId >= 0 && !WidgetProfileSelection.matchesActive(this, widgetId)) {
            openProtectedApp()
            return
        }
        if (WidgetPrivacy.isHidden(this)) {
            openProtectedApp()
            return
        }
        val title = input.text.toString()
        if (title.isBlank()) {
            finish()
            return
        }
        val id = try {
            CaptureInbox.forContext(this).add(
                title,
                if (isNote) CaptureInbox.SOURCE_WIDGET_NOTE else CaptureInbox.SOURCE_WIDGET,
                projectId = intent.getStringExtra(EXTRA_PROJECT_ID)
            )
        } catch (e: Exception) {
            Log.e(TAG, "Failed to save quick add", e)
            // Keep the dialog open so the typed title is not lost.
            toast(if (isNote) R.string.quick_capture_note_failed else R.string.quick_add_failed)
            return
        }
        // Id only, never the title: logcat ends up in bug reports.
        Log.d(TAG, "Saved quick add $id")
        // Show it in the widget now, as pending (WidgetData.withPendingCaptures).
        // Own try: the capture is already saved, so a failed redraw must not crash.
        try {
            TaskListWidgetProvider.refreshAll(this)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to refresh widget after quick add", e)
        }
        toast(if (isNote) R.string.quick_capture_note_saved else R.string.quick_add_saved)
        finish()
    }

    private fun openProtectedApp() {
        startActivity(Intent(this, CapacitorMainActivity::class.java).addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        ))
        finish()
    }

    private fun toast(message: Int) {
        Toast.makeText(applicationContext, message, Toast.LENGTH_SHORT).show()
    }

    companion object {
        /** The project of the widget whose "+" started this; absent for Today. */
        const val EXTRA_PROJECT_ID = "QUICK_ADD_PROJECT_ID"
        const val EXTRA_NOTE = "QUICK_ADD_NOTE"
        const val EXTRA_WIDGET_ID = "QUICK_ADD_WIDGET_ID"
        private const val TAG = "SP_QUICK_ADD"
    }
}
