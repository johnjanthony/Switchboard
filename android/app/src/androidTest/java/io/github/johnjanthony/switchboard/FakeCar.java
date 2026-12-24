package io.github.johnjanthony.switchboard;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;

/**
 * Says that a car is connected, as Android Auto's provider does, after an update with
 * CarConnectionState 2 (0: no car). In Java, since it runs in the test APK's own process,
 * where there is no Kotlin library.
 */
public class FakeCar extends ContentProvider {
	private static final String STATE = "CarConnectionState";
	private static int state = 0;

	@Override public boolean onCreate() { return true; }

	@Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
		MatrixCursor cursor = new MatrixCursor(new String[] {STATE});
		cursor.addRow(new Object[] {state});
		return cursor;
	}

	@Override public int update(Uri uri, ContentValues values, String selection, String[] args) {
		state = values.getAsInteger(STATE);
		getContext().sendBroadcast(new Intent("androidx.car.app.connection.action.CAR_CONNECTION_UPDATED"));
		return 1;
	}

	@Override public String getType(Uri uri) { return null; }
	@Override public Uri insert(Uri uri, ContentValues values) { return null; }
	@Override public int delete(Uri uri, String selection, String[] args) { return 0; }
}
