import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Text } from '@/components/translatable-text';
import { Container } from '@/components/container';
import type { LegalDoc } from '@/lib/legal';

/**
 * Public, statically-rendered legal page.
 *
 * These routes exist so /privacy and /terms resolve to real content when
 * crawled or shared, instead of falling through to the app shell. The same
 * text renders in the in-app modal from src/lib/legal.ts.
 */
export function LegalPage({ doc }: { doc: LegalDoc }) {
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingVertical: 28,
            maxWidth: 760,
            width: '100%',
            alignSelf: 'center',
          }}
          showsVerticalScrollIndicator={false}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 26, fontWeight: '700', marginBottom: 6 }}>
            {doc.title}
          </Text>
          <Text style={{ color: '#666666', fontSize: 13, marginBottom: 20 }}>
            Last updated {doc.updated}
          </Text>
          <Text style={{ color: '#CCCCCC', fontSize: 15, lineHeight: 23, marginBottom: 24 }}>
            {doc.summary}
          </Text>

          {doc.sections.map((section) => (
            <View key={section.heading} style={{ marginBottom: 24 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 17, fontWeight: '600', marginBottom: 8 }}>
                {section.heading}
              </Text>
              {section.body.map((para, i) => (
                <Text
                  key={`${section.heading}-${i}`}
                  style={{ color: '#BBBBBB', fontSize: 15, lineHeight: 23, marginBottom: 8 }}
                >
                  {para}
                </Text>
              ))}
            </View>
          ))}

          <View style={{ borderTopWidth: 1, borderTopColor: '#1A1A1A', paddingTop: 16, marginTop: 8 }}>
            <Text style={{ color: '#888888', fontSize: 14 }}>Questions: {doc.contact}</Text>
          </View>
        </ScrollView>
      </Container>
    </SafeAreaView>
  );
}
