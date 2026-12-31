# So that a crash report says where it was. The names are read back with the mapping of that build.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
# Google's push service would tell its statistics about each push, if they were there. They aren't, and it looks before it does.
-dontwarn com.google.firebase.analytics.connector.AnalyticsConnector
