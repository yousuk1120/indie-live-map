package com.indielivemap.app;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppSettingsPlugin.class); // 알림 설정 화면 열기
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
